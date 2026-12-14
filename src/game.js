const Phaser = window.Phaser;

const $ = (s) => document.querySelector(s);
let sex = 'macho', color = '#f28a27', petName = 'Dino', gameStarted = false;
const CREATION_KEY='tamagotchi-creation-v1';
let sceneRef, player, cursors, keys, apples, npcs = [], score = 0, lastHud = 0, lastBlink = 0, lastSave = 0, isSleeping = false, touchDirection = 0, lastAgeStage = '', bornAt = Date.now();
/** Transport for the common account save; separate from existing CloudStorage until the gated cutover. */
/** Keep the exact request, not the credentials. Retrying can never choose a newer base revision. */
function createSaveJournal({storage,scope,timestamp=Date.now}){
 const key=part=>'capurex-sync-intent-v1:'+scope+':'+part;
 return {
  put(part,body){
   storage.setItem(key(part),JSON.stringify({body,at:timestamp()}));
  },
  get(part){
   try{
    const found=JSON.parse(storage.getItem(key(part))||'null');
    const b=found?.body;
    if(!b||!Number.isSafeInteger(found.at)||timestamp()-found.at>7*86400000||found.at>timestamp()+120000||
     !Number.isSafeInteger(b.rev)||b.rev<0||typeof b.writeId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(b.writeId)||
     !b.value||typeof b.value!=='object'||Array.isArray(b.value))return null;
    return b;
   }catch(_){return null;}
  },
  clear(part,writeId){
   try{
    const current=JSON.parse(storage.getItem(key(part))||'null');
    if(current?.body?.writeId===writeId)storage.removeItem(key(part));
   }catch(_){}
  }
 };
}

/** Transport for the common account save; separate from existing CloudStorage until the gated cutover. */
function createSingleSave({send,getProof=()=>null,keepRecovery=()=>{},journal=null,clock=Date.now}){
 const seen=new Map(),chains=new Map(),loads=new Set();
 let closed=false;
 const error=(message,status)=>Object.assign(new Error(message),{status});
 async function request(part,body){
  const res=await send(part,{method:body?'POST':'GET',proof:getProof(),body});
  const data=await res.json();
  if(!res.ok)throw error(data.error||'No se guardó',res.status);
  if(!Number.isSafeInteger(data.rev)||data.rev<0)throw error('Revisión no válida',502);
  return data;
 }
 // Only a successful load can unlock writes. Clearing a stale revision never automatically reapplies a dirty local snapshot.
 async function load(part){
  if(closed||chains.has(part)||loads.has(part)||seen.get(part)?.pending)throw error('Hay cambios sin guardar',409);
  seen.delete(part);
  loads.add(part);
  try{
   let out=await request(part);
   const validate=data=>{
    if(closed)throw error('Sesión cerrada',401);
    if(data.ready!==(data.rev>0)||data.ready&&(!data.value||typeof data.value!=='object'))throw error('Guardado no válido',502);
   };
   validate(out);
   const owed=journal?.get(part);
   if(owed){
    if(out.lastWrite===owed.writeId&&out.rev===owed.rev+1)journal.clear(part,owed.writeId);
    else if(out.rev===owed.rev&&
      (part!=='game'||!out.ready||out.value.bornAt===owed.value.bornAt)){
     try{
      const ack=await request(part,owed);
      if(ack.rev!==owed.rev+1)throw error('Revisión inesperada',502);
      out=await request(part);validate(out);
      if(out.rev<ack.rev)throw error('No se confirmó la lectura del guardado',502);
      journal.clear(part,owed.writeId);
     }catch(e){
      if(![409,422].includes(e.status))throw e;
      keepRecovery(part,owed.value,e.status);journal.clear(part,owed.writeId);
      out=await request(part);validate(out);
     }
    }else{
     keepRecovery(part,owed.value,409);journal.clear(part,owed.writeId);
    }
   }
   seen.set(part,{rev:out.rev,value:out.value,paused:false,pending:null});
   return out;
  }finally{loads.delete(part);}
 }
 function queue(part,value){
  // Copy immediately so a later mutation of live state cannot change an in-flight write.
  const snapshot=structuredClone(value);
  const job=(chains.get(part)||Promise.resolve()).catch(()=>null).then(async()=>{
   const base=seen.get(part);
   if(closed||!base||base.paused||base.pending){if(base?.paused&&!closed)keepRecovery(part,snapshot,409);throw error('Recarga antes de guardar',409);}
   const key=part==='game'?'savedAt':part==='decor'?'editedAt':'at';
   snapshot[key]=Math.max(clock(),Number(base.value?.[key])+1||0,Number(snapshot[key])||0);
   if(part==='game'&&base.value&&snapshot.bornAt!==base.value.bornAt)throw error('No coincide la mascota',409);
   const body={rev:base.rev,writeId:crypto.randomUUID(),value:snapshot};
   if(journal)journal.put(part,body);
   base.pending=body;
   try{
    const out=await request(part,body);
    if(closed||seen.get(part)!==base)throw error('La sesión cambió',409);
    if(out.rev!==base.rev+1)throw error('Revisión inesperada',502);
    journal?.clear(part,body.writeId);
    base.pending=null;base.rev=out.rev;base.value=snapshot;
    return out.rev;
   }catch(e){
    base.paused=true;keepRecovery(part,structuredClone(snapshot),e.status||0);
    if([409,422].includes(e.status))journal?.clear(part,body.writeId);
    throw e;
   }
  });
  chains.set(part,job);
  job.finally(()=>{if(chains.get(part)===job)chains.delete(part)}).catch(()=>{});
  return job;
 }
 async function recoverAfterReload(part) {
  if(closed||chains.has(part))throw error('Hay un guardado en marcha',409);
  // Recovery copy remains independent; reload consumes only the server snapshot.
  const base=seen.get(part);
  if(base?.pending&&!base.paused)throw error('Hay cambios sin guardar',409);
  seen.delete(part);
  return load(part);
 }
 function close(){closed=true;seen.clear();}
 return {load,queue,recoverAfterReload,close};
}

/** A live Telegram launch may not use its independent save until the server confirms the save mode. */
async function resolveCapuSaveMode({origin,query,initData,fetcher,timeout=6000}){
 if(origin!=='https://capurex.lalibertadmovil.workers.dev')return '';
 if(query.get('singleSave')==='android'&&query.get('apkDemo')==='1'&&!initData)return 'android';
 if(query.get('capurex')!=='1'||!initData)return '';
 try{
  const res=await fetcher('/api/capurex/save-mode'+(query.get('androidPilot')==='1'?'?enroll=1':''),{
   method:'GET',cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(timeout),
   headers:{'x-telegram-init-data':initData}
  });
  const reply=await res.json();
  if(!res.ok||!['telegram','original','hold'].includes(reply?.mode))return 'hold';
  return reply.mode==='original'?'':reply.mode;
 }catch(_){return 'hold';}
}

const capuSyncMode=await resolveCapuSaveMode({origin:location.origin,query:new URLSearchParams(location.search),initData:window.Telegram?.WebApp?.initData,fetcher:fetch});

const capuSyncActive=(capuSyncMode==='telegram'||capuSyncMode==='android')&&location.origin==='https://capurex.lalibertadmovil.workers.dev';
let capuSyncReady=false,capuSyncError=false,capuSyncTimer=null,capuSyncPending=null;
let capuSyncLastPlacement=null;
const capuSingle=capuSyncActive?createSingleSave({
 journal:createSaveJournal({storage:localStorage,scope:capuSyncMode}),
 getProof:()=>capuSyncMode==='telegram'?window.Telegram?.WebApp?.initData:null,
 send:(part,{method,proof,body})=>fetch('/api/capurex/single-save?part='+encodeURIComponent(part),{
  method,credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(8000),
  headers:{...(proof?{'x-telegram-init-data':proof}:{}),...(body?{'Content-Type':'application/json'}:{})},
  ...(body?{body:JSON.stringify(body),keepalive:true}:{})
 }),
 keepRecovery:(part,snapshot)=>{
  // Pilot recovery never shares the local-only APK key and is never imported automatically.
  try{localStorage.setItem('capurex-single-recovery-'+part,JSON.stringify(snapshot));}catch(_){}
 }
}):null;
function capuPublishLocalNotice(save){
 if(capuSyncMode!=='android'||!save?.meters||!capuSyncReady)return;
 const m=save.meters,l=save.life;
 // Read-only, minimal local state for native care notices; no auth token or online data is exposed.
 window.capurexAndroidCare=Object.freeze({
  name:save.name,born:save.bornAt,saved:save.savedAt,hunger:m.hunger,thirst:m.thirst,clean:m.clean,energy:m.energy,
  sick:!!(l?.sick&&!l.treated),sleep:!!save.isSleeping,inside:!!save.homeInside,litter:save.poopCount,first:save.firstLitterAt,next:save.nextPottyAt
 });
}
function capuSyncChanged(raw){
 if(!capuSyncReady||capuSyncError)return;
 capuSyncPending=raw;
 const snap=JSON.parse(raw),placement=(snap.homeInside?'inside':'outside')+':'+!!snap.isSleeping;
 if(capuSyncLastPlacement!==placement){
  capuSyncLastPlacement=placement;
  capuSyncFlush();return;
 }
 if(capuSyncTimer)return;
 capuSyncTimer=setTimeout(capuSyncFlush,900);
}
function capuSyncFlush(){
 clearTimeout(capuSyncTimer);capuSyncTimer=null;
 if(!capuSyncPending||capuSyncError||!capuSyncReady)return;
 const raw=capuSyncPending;capuSyncPending=null;
 const snapshot=JSON.parse(raw);
 void capuSingle.queue('game',snapshot).then(()=>capuPublishLocalNotice(snapshot)).catch(e=>{
  if(capuSyncError)return;
  capuSyncError=true;
  const draft=capuSyncPending||raw;
  try{localStorage.setItem('capurex-single-recovery-game',draft);}catch(_){}
  toast(e.status===409?'Se abrió otra copia. Este cambio no ha reemplazado tu partida. Cierra y vuelve a entrar.':'No se ha podido sincronizar. Tu borrador queda en este dispositivo.');
 });
}
async function capuSyncPart(part,value){
 if(!capuSyncReady||capuSyncError)return false;
 try{await capuSingle.queue(part,value);return true;}
 catch(_){toast('No se guardó este cambio de decoración. Cierra y vuelve a entrar antes de intentarlo.');return false;}
}
async function capuSharedDecorRestore(){
 const list=[['decor','dinomundo-home-decor-v1'],...[0,1,2].map(i=>['design-'+(i+1),roomSlotKey(i)])];
 for(const [part,key] of list){
  let next=await capuSingle.load(part);
  if(!next.ready&&capuSyncMode==='telegram'){
   // An error is not proof that the original slot was empty.
   const old=await new Promise((ok,fail)=>boundedCloudCall(cb=>cloudGet(key,cb),(err,raw)=>{
    if(err)return fail(err);try{ok(raw?JSON.parse(raw):null);}catch(e){fail(e);}
   }));
   if(old){await capuSingle.queue(part,old);next=await capuSingle.load(part);}
  }
  if(!next.ready)continue;
  if(part==='decor')restoreRoomDecor(next.value,true);
  else roomSlots[Number(part.slice(-1))-1]=next.value;
 }
 roomSlotsLoaded=true;
}
async function capuSyncRestore(){
 cloudRestorePending=true;setCreationLoading(true);
 try{
  if(capuSyncMode==='telegram'&&!window.Telegram?.WebApp?.initData)throw Error('Sesión de Telegram no verificada.');
  let current=await capuSingle.load('game'), original=null;
  if(capuSyncMode==='telegram'){
   // Import only the authenticated cloud save; never seed from local or an unrelated APK.
   original=await capurexCloudValue(CLOUD_SAVE_KEY)||await capurexCloudValue('dinomundo-save-v5');
  }
  if(!current.ready){
   if(!original)throw Error('Abre primero tu partida original de Telegram para vincularla.');
   await capuSingle.queue('game',original);
   current=await capuSingle.load('game');
  }
  if(original&&original.bornAt!==current.value?.bornAt)throw Error('La mascota no coincide con la partida de Telegram.');
  const base=current.value;
  // Paid balances are not read from or written through this prototype.
  // Until normal authenticated wallet/inventory loading is wired, this stays staging-only.
  const projected={...base,...(original?{inventory:original.inventory,gems:original.gems,legacyMedals:original.legacyMedals}:{})};
  if(!restoreSavedState(projected))throw Error('No se pudo cargar el progreso compartido.');
  await capuSharedDecorRestore();
  if(capuSyncMode==='telegram'){
   // An authenticated read of all slots succeeded; only now may the APK create an intentionally empty slot.
   const synced=await fetch('/api/capurex/single-save-ready',{method:'POST',headers:{'x-telegram-init-data':window.Telegram.WebApp.initData},cache:'no-store',signal:AbortSignal.timeout(6000)});
   if(!synced.ok)throw Error('La copia se ha guardado, pero Android aún no está listo. Vuelve a abrir CapuRex.');
  }
  capuSyncLastPlacement=(projected.homeInside?'inside':'outside')+':'+!!projected.isSleeping;
  localSave=projected;localProgressLoaded=true;capuSyncReady=true;capuPublishLocalNotice({...base,poopCount,firstLitterAt,nextPottyAt});
  if(capuSyncMode==='telegram'&&new URLSearchParams(location.search).get('androidReturn')==='1'){
   capurexTransferInfo('Partida preparada. Ya puedes volver a la app CapuRex.');
   setTimeout(()=>{try{window.Telegram.WebApp.close?.();}catch(_){}},650);
  }
 }catch(error){
  capurexRestoreBlocked=true;
  capurexTransferInfo(error.message||'No se pudo abrir la partida compartida.');
 }finally{
  reflectRestoredCreation();cloudRestorePending=false;setCreationLoading(false);updateHud();
  if(capuSyncReady||capurexRestoreBlocked)document.querySelectorAll('#nameInput,[data-sex],[data-color]').forEach(x=>x.disabled=true);
  if(capurexRestoreBlocked)$('#start').disabled=true;
 }
}

const SAVE_KEY=capuSyncActive?'capurex-single-game-v1':'dinomundo-save-v5';
let localProgressLoaded=false,localSave=null,cloudRestorePending=false,cloudWriteAllowed=false,hiddenAt=0,resumeClock=false;
/** Transport used only with consent in the staged browser-compatibility pilot. */
const syncPath='/api/capurex/shared-progress';
function createSharedMirror({getInitData,fetcher=fetch,onProblem=()=>{}}){
 const received=new Map(),chains=new Map();
 function report(part,status){try{onProblem(part,status);}catch(_){}}
 async function send(part,method,body){
  const init=getInitData();
  if(!init)throw Object.assign(Error('Missing signed Telegram data'),{status:401});
  const response=await fetcher(syncPath+'?part='+encodeURIComponent(part),{method,credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(6000),
   headers:{'x-telegram-init-data':init,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  const output=await response.json().catch(()=>({}));if(!response.ok)throw Object.assign(Error('Unable to sync'),{status:response.status});
  if(!Number.isSafeInteger(output.rev)||output.rev<0)throw Error('Missing server revision');
  return output;
 }
 // Only call for a value already read from the trusted Telegram CloudStorage
 // or only after that store acknowledges its verified write. Never from stale localStorage.
 function mirrorVerified(part,raw,{initial=false}={}){
  const next=(chains.get(part)||Promise.resolve()).catch(()=>null).then(async()=>{
   if(!raw)return null;
   let value;try{value=JSON.parse(raw);}catch(_){return null;}
   if(!received.has(part)){
    if(!initial){report(part,409);return null;}
    const current=await send(part,'GET');
    // A reopen may find an existing central copy. Do not silently use the new revision to overwrite it.
    const localTs=value.savedAt??value.editedAt??value.at,remoteTs=current.value?.savedAt??current.value?.editedAt??current.value?.at;
    if(current.rev>0&&(!Number.isSafeInteger(localTs)||!Number.isSafeInteger(remoteTs)||localTs<remoteTs||
       (part==='game'&&value.bornAt!==current.value?.bornAt))){report(part,409);return null;}
    received.set(part,{rev:current.rev,raw:current.rev>0&&localTs===remoteTs?raw:null});
   }
   const old=received.get(part);
   if(old.paused)return null;
   if(old.raw===raw)return old.rev;
   const body={rev:old.rev,writeId:crypto.randomUUID(),value};
   const result=await send(part,'POST',body);
   received.set(part,{rev:result.rev,raw});return result.rev;
  }).catch(e=>{if(received.has(part))received.set(part,{...received.get(part),paused:true});report(part,e.status||503);return null;});
  chains.set(part,next);next.finally(()=>{if(chains.get(part)===next)chains.delete(part)}).catch(()=>{});
  return next;
 }
 return {mirrorVerified};
}
const capuPilotMirror=(new URLSearchParams(location.search).get('websync')==='1'&&location.origin==='https://capurex.lalibertadmovil.workers.dev')?createSharedMirror({getInitData:()=>window.Telegram?.WebApp?.initData}):null;
const CLOUD_SAVE_KEY='dinomundo-save-v6', CLOUD_TIMEOUT=8000;
let verifiedCloudSave=null, cloudSaveInFlight=false, queuedCloudSave=null, cloudSaveUnverified=false;
// Stable order: the album stores two bits per neighbor. Append only.
const DINO_NEIGHBOR_NAMES=['Pipo','Luna','Tito','Nube','Roco','Brisa','Menta','Tiza','Junco','Chispa'];
let dinoNeighborMemory={};
const DINO_TRAVEL_BOOK={valley:['🌳','Valle Verde'],lake:['🏞️','Lago de los Juncos'],hills:['🌄','Colinas Doradas'],river:['💧','Riachuelo'],forest:['🌲','Bosque Antiguo'],canyon:['🪨','Cañón Rojo'],lookout:['🌋','Mirador del Volcán'],lava:['🔥','Cueva de Lava'],caves:['💎','Grutas Cristalinas'],'shared-plaza':['🌍','Plaza del Valle'],
 'road-left':['🏘️','Camino del oeste'],'road-right':['🏘️','Camino del este'],
 'road-left-park':['🌿','Parque de los Helechos'],'road-left-memorial':['🌼','Jardín de la Memoria'],
 'road-left-butterfly':['🦋','Jardín de Mariposas'],'road-right-gym':['🪵','Gimnasio de Troncos'],
 'road-right-water':['💦','Parque del Agua'],'road-right-picnic':['🧺','Merendero del Roble'],
 'road-left-return':['↩️','Atajo al valle (oeste)'],'road-right-return':['↩️','Atajo al valle (este)']};
function readDinoNeighborMemory(raw){
 const clean={};
 for(const name of DINO_NEIGHBOR_NAMES){
  const v=raw?.[name];if(typeof v==='string'&&/^[bp][1-9]$/.test(v))clean[name]=v;
 }
 return clean;
}
function recordDinoNeighborRound(memory,name,kind){
 const clean=readDinoNeighborMemory(memory),code=kind==='ball'?'b':kind==='play'?'p':null;
 if(code&&DINO_NEIGHBOR_NAMES.includes(name))clean[name]=code+Math.min(9,1+(Number(clean[name]?.[1])||0));
 return clean;
}

function telegramCloud(){
 const app=window.Telegram?.WebApp;
 try{return app&&(!app.isVersionAtLeast||app.isVersionAtLeast('6.9'))?app.CloudStorage:null;}
 catch(_){return null;}
}
function cloudGet(key,done){
 const cloud=telegramCloud();
 if(!cloud?.getItem){done(Error('CloudStorage no disponible'));return;}
 try{cloud.getItem(key,done);}catch(error){done(error);}
}
function cloudSet(key,value,done=()=>{}){
 const cloud=telegramCloud();
 if(!cloud?.setItem){done(Error('CloudStorage no disponible'));return;}
 try{cloud.setItem(key,value,done);}catch(error){done(error);}
}
function boundedCloudCall(call,done){
 let settled=false;
 const finish=(...args)=>{if(settled)return;settled=true;clearTimeout(timer);done(...args);};
 const timer=setTimeout(()=>finish(Error('Telegram no respondió a tiempo')),CLOUD_TIMEOUT);
 call(finish);
}
function decodeSave(value){
 if(!value)return null;
 const save=JSON.parse(value);
 if(!save||typeof save.meters!=='object'||!save.meters||!Number.isFinite(Number(save.bornAt)))throw Error('Partida no válida');
 return save;
}
function saveTime(save){return Number(save?.savedAt)||0;}
function cacheProgress(raw){
 try{localStorage.setItem(SAVE_KEY,raw);}catch(error){console.warn('No se pudo guardar el progreso local',error);}
}
function markCloudSaveUnverified(){
 cloudSaveUnverified=true;
 try{
  const raw=localStorage.getItem(SAVE_KEY);
  if(raw){const save=decodeSave(raw);cacheProgress(JSON.stringify({...save,cloudUnverified:true}));}
 }catch(error){console.warn('No se pudo marcar la copia local',error);}
}
function queueCloudSave(raw){
 if(!cloudWriteAllowed)return;
 queuedCloudSave=raw;
 if(cloudSaveInFlight)return;
 cloudSaveInFlight=true;
 const candidate=queuedCloudSave;queuedCloudSave=null;
 const finish=err=>{
  cloudSaveInFlight=false;
  if(err){cloudWriteAllowed=false;queuedCloudSave=null;markCloudSaveUnverified();console.warn('Copia de Telegram protegida; se mantiene el guardado local',err);toast('☁️ No se ha actualizado la copia de Telegram. Tu progreso sigue en este dispositivo.');return;}
  verifiedCloudSave=candidate;
  void capuPilotMirror?.mirrorVerified('game',candidate);
  if(queuedCloudSave)queueCloudSave(queuedCloudSave);
 };
 boundedCloudCall(cb=>cloudGet(CLOUD_SAVE_KEY,cb),(err,current)=>{
  if(err){finish(err);return;}
  // Another device may have advanced since startup. Never write over its copy.
  if((current||null)!==verifiedCloudSave){finish(Error('La copia de Telegram ha cambiado'));return;}
  boundedCloudCall(cb=>cloudSet(CLOUD_SAVE_KEY,candidate,cb),(writeError,ok)=>finish(writeError||(ok===false?Error('Telegram rechazó el guardado'):null)));
 });
}
const meters = { hunger: 82, thirst: 82, clean: 92, energy: 90, happiness: 88 };
function normalizePetLife(raw){
 const n=(v,min,max,d)=>Number.isFinite(Number(v))&&v!=null?Math.max(min,Math.min(max,Number(v))):d;
 const care=['pet','play','wash'].includes(raw?.favorite)?raw.favorite:'pet';
 return {bond:n(raw?.bond,0,100,24),strain:n(raw?.strain,0,120,0),sick:raw?.sick===true,
  remedy:n(raw?.remedy,0,45,0),treated:raw?.sick===true&&raw?.treated===true,lastCare:n(raw?.lastCare,0,Number.MAX_SAFE_INTEGER,0),favorite:care};
}
let petLife=normalizePetLife(null),comfortUntil=0,lastCareCommand='',careUnlockTimer;
function advancePetLife(life,m,seconds,{resting=false,sheltered=false}={}){
 const elapsed=Math.max(0,Math.min(3,seconds||0));
 const pressure=(m.clean<19?1.2:0)+(m.thirst<19?1.35:0)+(m.energy<16?.85:0)+(m.hunger<16?.7:0);
 const caring=m.thirst>=42&&m.hunger>=34&&m.energy>=22&&m.clean>=40;
 if(!life.sick){
  life.strain=Math.max(0,Math.min(120,life.strain+elapsed*(pressure>0?pressure:-(resting?3:1.55))));
  if(life.strain>=120){life.sick=true;life.remedy=0;return 'sick';}
 }else{
  if(life.remedy>0)life.remedy=Math.max(0,life.remedy-elapsed*(resting&&sheltered?2:1));
  if(life.strain>0)life.strain=Math.max(0,life.strain-elapsed*(life.treated?2.75:caring?(resting?2:1):0));
  if(life.remedy<=0&&life.strain<=3){life.strain=0;life.sick=false;life.treated=false;return 'recovered';}
 }
 return '';
}
const PET_BORED_AFTER_MS=5*60*1000,PET_CRY_REST_MS=12000;
let petLastInteractionAt=null,petBored=false;
function shouldPetBeBored(now,lastInteraction){
 return Number.isFinite(now)&&Number.isFinite(lastInteraction)&&now-lastInteraction>=PET_BORED_AFTER_MS;
}
function notePetInteraction(now=window.performance?.now?.()??Date.now()){
 petLastInteractionAt=now;
 if(petBored){petBored=false;refreshMood();}
}
function updatePetIdle(now){
 if(petLastInteractionAt===null)petLastInteractionAt=now;
 const bored=shouldPetBeBored(now,petLastInteractionAt);
 if(bored!==petBored){petBored=bored;refreshMood();}
}
const DINO_NEEDS=Object.freeze({
 sick:{icon:'🤒',label:'Enfermo',line:'No me encuentro bien. ¿Me ayudas a recuperarme?',priority:0,repeat:240000},
 crying:{icon:'😢',label:'Está llorando',line:'Estoy muy triste. Me vendría bien compañía.',priority:1,repeat:300000},
 thirst:{icon:'💧',label:'Tiene sed',line:'Tengo sed. ¿Me das agua?',priority:2,repeat:540000},
 hunger:{icon:'🍎',label:'Tiene hambre',line:'Tengo hambre. ¿Me das una manzana?',priority:3,repeat:360000},
 cold:{icon:'🥶',label:'Tiene frío',line:'Tengo frío. Estaría mejor a cubierto.',priority:4,repeat:600000},
 hot:{icon:'🥵',label:'Tiene calor',line:'Tengo calor. Me vendrían bien agua y sombra.',priority:4,repeat:600000},
 odor:{icon:'🟢',label:'La casa huele mal',line:'Mi casa huele mal. Hay que limpiar la caja de arena.',priority:5,repeat:480000},
 dirty:{icon:'🫧',label:'Está manchado',line:'Estoy manchado. ¿Me das un baño?',priority:6,repeat:480000},
 tired:{icon:'😴',label:'Está cansado',line:'Me pesan los ojos. Me vendría bien dormir.',priority:7,repeat:600000},
 sad:{icon:'🥺',label:'Está triste',line:'Estoy un poco triste. ¿Me haces compañía?',priority:8,repeat:540000},
 bored:{icon:'🎾',label:'Está aburrido',line:'Me aburro. ¿Jugamos un rato?',priority:9,repeat:540000},
 wet:{icon:'💦',label:'Está mojado',line:'Estoy mojado. Voy a tardar un ratito en secarme.',priority:10,repeat:600000},
 recovery:{icon:'🤍',label:'Recuperándose',line:'Estoy recuperándome. Descansar me ayuda.',priority:11,repeat:0},
 sleeping:{icon:'💤',label:'Está durmiendo',line:'Estoy descansando.',priority:12,repeat:0,quiet:true}
});
const DINO_ODOR_WAIT=18*60*1000;
let firstLitterAt=0,activeDinoNeeds=[],needAlertAt=0;
const dinoNeedSpoken=new Map(),dinoNeedPending=new Set();
function classifyDinoNeeds(m,life,ctx={},previous=[]){
 const h=(id,value,start,end)=>value<(previous.includes(id)?end:start);
 const list=[];
 if(life.sick)list.push(life.treated?'recovery':'sick');
 if(h('crying',m.happiness,19,24)&&!ctx.comfort)list.push('crying');
 else if(h('sad',m.happiness,42,49)&&!ctx.comfort)list.push('sad');
 if(h('thirst',m.thirst,28,37))list.push('thirst');
 if(h('hunger',m.hunger,28,36))list.push('hunger');
 if(ctx.thermal==='cold'||ctx.thermal==='hot')list.push(ctx.thermal);
 if(ctx.poop>=2||(ctx.poop>0&&ctx.litterAt>0&&ctx.now-ctx.litterAt>=DINO_ODOR_WAIT))list.push('odor');
 if(h('dirty',m.clean,56,66))list.push('dirty');
 if(h('tired',m.energy,25,36)&&!ctx.sleeping)list.push('tired');
 if(ctx.bored&&!ctx.sleeping&&!ctx.comfort)list.push('bored');
 if(ctx.wet>=(previous.includes('wet')?.24:.42))list.push('wet');
 if(ctx.sleeping)list.push('sleeping');
 return list.sort((a,b)=>DINO_NEEDS[a].priority-DINO_NEEDS[b].priority);
}
function getDinoNeeds(now=Date.now(),previous=activeDinoNeeds){
 return classifyDinoNeeds(meters,petLife,{thermal:lastThermalStatus,poop:poopCount,litterAt:firstLitterAt,now,sleeping:isSleeping,comfort:now<comfortUntil,bored:petBored,wet:petThermal.wet},previous);
}
function dinoNeedAction(key){
 if(!sceneRef||!player?.active||neighborhood||decorMode())return null;
 const x=player.x,own=homeInside&&!guestShelter&&!plotReturn;
 const canGoHome=!homeInside&&!plotReturn&&!canEnterGuestShelter();
 const home=()=>canGoHome?(nearHomeDoor(x)?{id:'home-enter',label:'Entrar a mi refugio'}:{id:'home-walk',label:'Ir a mi refugio'}):null;
 if(key==='odor'&&own&&poopCount&&!sceneRef.litterClean&&!sceneRef.litterVisit)return {id:'clean-home',label:'Limpiar caja'};
 if(isSleeping)return key==='sleeping'?{id:'wake',label:'Despertar'}:null;
 if(sceneRef.bedWalk)return null;
 if(key==='sick'&&!petLife.treated)return {id:'medicine',label:'Cuidar salud'};
 if(key==='crying'||key==='sad')return {id:'pet',label:'Acariciar'};
 if(key==='thirst'){
  const accessible=!plotReturn&&(homeInside||onSharedPlaza(x)||lakeDrinkHere(x)||riverDrinkHere(x));
  return accessible?{id:'drink',label:'Dar agua'}:!plotReturn?{id:'water-walk',label:'Ir a beber'}:null;
 }
 if(key==='hunger'){
  const hasApples=onlineRegistered?(shelterShop?.admin_free===true||!walletFresh||walletBalance.apples>0):inventory>0;
  return hasApples?{id:'eat',label:'Dar manzana'}:!plotReturn?{id:'map',label:'Buscar manzanas'}:null;
 }
 if(key==='cold')return {id:'warm',label:'Dar calor'};
 if(key==='hot')return {id:'cool',label:'Refrescar'};
 if(key==='dirty')return !plotReturn&&(homeInside||lakeDrinkHere(x)||riverDrinkHere(x))?{id:'wash',label:'Dar un baño'}:home();
 if(key==='tired'||key==='recovery')return own?{id:'sleep',label:'Dormir'}:home();
 if(key==='odor')return home();
 if(key==='bored')return {id:'play',label:'Jugar'};
 return null;
}
function dinoNeedElements(box,keys){
 if(!box)return;
 const rows=keys.map(key=>[key,dinoNeedAction(key)]);
 const hash=rows.map(([key,action])=>key+':'+(action?.id??'')).join('|');
 if(box.dataset.needSignature===hash)return;
 box.dataset.needSignature=hash;
 const focused=box.contains(document.activeElement)?document.activeElement.dataset.needKey:null;
 box.replaceChildren();
 for(const [key,action] of rows){
  const n=DINO_NEEDS[key],el=document.createElement('li'),text=document.createElement('span');
  el.className='dino-need-chip';el.dataset.need=key;text.textContent=n.icon+' '+n.line;el.append(text);
  if(action){
   const b=document.createElement('button');b.type='button';b.dataset.needKey=key;b.dataset.needAction=action.id;
   b.textContent=action.label;el.append(b);
  }
  box.append(el);
 }
 if(!keys.length){const el=document.createElement('li');el.className='dino-need-chip';el.textContent='🌿 Todo bien';box.append(el);}
 if(focused)box.querySelector('button[data-need-key="'+focused+'"]')?.focus({preventScroll:true});
}
function performDinoNeedShortcut(button){
 const key=button.dataset.needKey,keys=getDinoNeeds();
 const action=keys.includes(key)?dinoNeedAction(key):null;
 if(!action||action.id!==button.dataset.needAction){dinoNeedElements($('#dinoNeedDetails'),keys);return;}
 closeNeedsPanel();
 if(action.id==='home-walk'){travelToDinoSpot({key:'my-refuge',x:HOME_DOOR_X,reach:54},'tu refugio');return;}
 if(action.id==='home-enter'){enterHome();return;}
 if(action.id==='map'){openDinoDestinations();return;}
 if(action.id==='water-walk'){routeToValleyWater();return;}
 if(action.id==='clean-home'){cleanHouse();return;}
 if(action.id==='wake'){wakeUp(true);return;}
 performAction(action.id);
}
function careCommandHints(needs,{asleep=false,indoors=false,own=false,canHome=false,apples=true,bath=false,cleaning=false,bathing=false,drinking=false,bedWalk=false,eating=false}={}){
 const chosen=new Map();
 if(asleep||bedWalk)return chosen;
 const actionFor={
  sick:'petMedicine',crying:'petStroke',sad:'petStroke',thirst:drinking?null:'drink',
  hunger:eating?null:apples?'eat':'zone',cold:'warmPet',hot:'coolPet',
  odor:own&&!cleaning?'cleanHome':canHome?'home':null,
  dirty:bathing?null:bath?'wash':canHome?'home':null,
  tired:own?'rest':canHome?'home':null,recovery:own?'rest':canHome?'home':null,
  bored:'play'
 };
 for(const key of needs){
  const id=Object.hasOwn(actionFor,key)?actionFor[key]:null;
  if(!id)continue;
  const why=key==='hunger'&&!apples?'Tiene hambre. Busca manzanas en el valle.':DINO_NEEDS[key].label+'.';
  const prev=chosen.get(id);
  if(prev){prev.why+=' '+why;continue;}
  if(chosen.size>=3)continue;
  chosen.set(id,{key,why,level:key==='sick'||key==='crying'?'urgent':'needed'});
 }
 return chosen;
}
const commandCareIds=['petMedicine','petStroke','drink','eat','zone','warmPet','coolPet','cleanHome','wash','rest','play','home'];
function renderCareCommandHint(el,hint){
 if(!el)return;
 const level=hint?.level??'',why=hint?.why??'';
 if((el.dataset.careHint??'')!==level){if(level)el.dataset.careHint=level;else delete el.dataset.careHint;}
 if((el.getAttribute('aria-description')??'')!==why){if(why)el.setAttribute('aria-description',why);else el.removeAttribute('aria-description');}
}
function syncCareCommandHints(needs=activeDinoNeeds){
 const scene=sceneRef,x=player?.x,own=homeInside&&!plotReturn&&!guestShelter;
 const draw=gameStarted&&scene&&player?.active&&!decorMode();
 const place={asleep:isSleeping,indoors:homeInside,own,canHome:!homeInside&&!plotReturn&&!scene?.parcelView&&!canEnterGuestShelter(),
  apples:onlineRegistered?(shelterShop?.admin_free===true||!walletFresh||walletBalance.apples>0):inventory>0,
  bath:!plotReturn&&(homeInside||lakeDrinkHere(x)||riverDrinkHere(x)),
  cleaning:!!(scene?.litterClean||scene?.litterVisit),bathing:!!scene?.washRitual,drinking:!!(scene?.bowlSip||['bowl','fountain','water-valley'].includes(scene?.dinoPlanMotion?.kind)),bedWalk:!!scene?.bedWalk,eating:!!scene?.mealVisual};
 const marks=draw?careCommandHints(needs,place):new Map();
 if(plotReturn||guestShelter){
  // Don't point to another player's home, belongings or private controls.
  for(const id of ['home','zone','cleanHome'])marks.delete(id);
 }
 let careTab=null;
 for(const id of commandCareIds){
  const e=$('#'+id),mark=marks.get(id);
  renderCareCommandHint(e,mark);
  if(mark&&e?.parentElement?.id==='careActions'&&(!careTab||mark.level==='urgent'))careTab=mark;
 }
 const tab=$('#actionTabs [data-action-tab="care"]');
 renderCareCommandHint(tab,tab?.getAttribute('aria-expanded')==='false'?careTab:null);
}

function syncDinoNeeds(){
 const now=Date.now(),next=getDinoNeeds(now);
 for(const key of activeDinoNeeds)if(!next.includes(key))dinoNeedPending.delete(key);
 for(const key of next){
  const n=DINO_NEEDS[key],when=dinoNeedSpoken.get(key)??-Infinity;
  if(!n.quiet&&(!activeDinoNeeds.includes(key)||n.repeat&&now-when>=n.repeat)&&now-when>45000)dinoNeedPending.add(key);
 }
 activeDinoNeeds=next;syncCareCommandHints(next);
 if($('#needsPanel')?.hidden===false)dinoNeedElements($('#dinoNeedDetails'),next);
 if(!gameStarted||!sceneRef||hiddenAt||now<needAlertAt||$('#bubble')?.hidden===false)return;
 const alert=$('#dinoNeedAlert'),urgent=next.find(k=>dinoNeedPending.has(k));
 if(!alert||!urgent||$('#needsPanel')?.hidden===false||$('#dinoMissionsPanel')?.hidden===false||$('#festivalPanel')?.hidden===false)return;
 if(sceneRef.petWish&&DINO_WISH_CARE_FIRST.includes(urgent))closeDinoWish();
 else if(sceneRef.petWish&&['bored','sad','crying'].includes(urgent)){dinoNeedPending.delete(urgent);dinoNeedSpoken.set(urgent,now);return;}
 const n=DINO_NEEDS[urgent];dinoNeedPending.delete(urgent);dinoNeedSpoken.set(urgent,now);needAlertAt=now+14500;
 alert.textContent=n.icon+' '+petName+': «'+n.line+'»';alert.hidden=false;
 clearTimeout(syncDinoNeeds.timer);syncDinoNeeds.timer=setTimeout(()=>{alert.hidden=true;},3900);
}
function openNeedsPanel(){
 closeFestivalPanel();closeDailyMissions();closeDinoPlanPanel();
 const panel=$('#needsPanel');if(!panel)return;
 dinoNeedElements($('#dinoNeedDetails'),getDinoNeeds());renderDinoBond();renderDinoAlbum();syncDinoAudioSetting();syncDinoEffectsSetting();
 panel.hidden=false;const body=panel.querySelector('.dino-status-scroll');if(body)body.scrollTop=0;$('#closeDinoNeeds')?.focus({preventScroll:true});syncTelegramBackButton();
}
let capuSettingsOpener=null;
function showCapuSettingsTab(tab){
 if(!['game','online','guide'].includes(tab))return;
 for(const button of document.querySelectorAll('[data-capu-settings]')){
  const shown=button.dataset.capuSettings===tab;
  button.setAttribute('aria-pressed',String(shown));
  document.getElementById(button.getAttribute('aria-controls')).hidden=!shown;
 }
 $('#capuSettingsTitle').textContent=tab==='guide'?'📘 Cómo jugar':'⚙️ Ajustes';
 $('#capuSettings .capu-settings-body').scrollTop=0;
 if(tab==='online'){loadSocialSettings();loadChatAlerts();}
 else if(tab==='game'){syncDinoAudioSetting();syncDinoEffectsSetting();}
}
function openCapuSettings(tab='game',trigger=null){
 const panel=$('#capuSettings');if(!panel)return;
 const resume=panel.hidden;
 if(resume){
  capuSettingsOpener=trigger??document.activeElement;
  closeNeedsPanel();closeFestivalPanel();closeDailyMissions();closeDinoDestinations(false);
  closeDinoPlanPanel();closePrivateChat();closePlazaChat();if(!$('#socialHub')?.hidden)closeSocialHub();
  touchDirection=0;resetEdgeSteering();
  panel.hidden=false;
 }
 showCapuSettingsTab(tab);
 if(resume)$('#closeCapuSettings')?.focus({preventScroll:true});
 syncTelegramBackButton();
}
function closeCapuSettings(restore=true){
 const panel=$('#capuSettings');if(!panel||panel.hidden)return;
 panel.hidden=true;
 if(restore){
  const opener=capuSettingsOpener;
  if(opener?.getClientRects().length)opener.focus({preventScroll:true});
  else $('#openCapuSettings')?.focus({preventScroll:true});
 }
 capuSettingsOpener=null;syncTelegramBackButton();
}
function openCapuFirstWalk(){
 closeCapuSettings(false);
 if(!firstWalk)firstWalk={steps:0,hidden:false,dismissed:false};
 else{firstWalk.hidden=false;firstWalk.dismissed=false;}
 saveProgress();openDinoPlanPanel();renderFirstWalk();
 requestAnimationFrame(()=>$('#dinoFirstWalk')?.scrollIntoView?.({block:'nearest'}));
}
function closeNeedsPanel(){
 const panel=$('#needsPanel');if(panel)panel.hidden=true;syncTelegramBackButton();
}
function paintLitterOdor(scene,time){
 if(!homeInside||!poopCount||!activeDinoNeeds.includes('odor')||time<(scene.nextLitterOdor??0))return;
 scene.nextLitterOdor=time+3700;
 for(let i=0;i<2;i++){
  const wisp=scene.add.ellipse(roomFixedX('litter')+11+i*12,roomFixedY('litter')-10-i*6,7,10,i?0xa9a86b:0x9ab373,.19+.048*poopCount).setName('litter-odor').setDepth(DINO_FRONT_DEPTH+.09);
  scene.tweens.add({targets:wisp,x:wisp.x+(i?9:-9),y:wisp.y-24,alpha:0,scaleX:1.55,scaleY:1.1,duration:950+i*180,onComplete:()=>wisp.destroy()});
 }
}

const DINO_FESTIVAL_THEMES=Object.freeze({
 none:{name:'Sin adornos',icon:'🌿'},
 christmas:{name:'Navidad',icon:'🎄'},
 halloween:{name:'Halloween',icon:'🎃'},
 newyear:{name:'Año Nuevo',icon:'✨'},
 lunar:{name:'Festival lunar',icon:'🏮'},
 spring:{name:'Pascua',icon:'🥚'},
 carnival:{name:'Carnaval',icon:'🎭'},
 love:{name:'San Valentín',icon:'💗'},
 memorial:{name:'Día de Muertos',icon:'🕯️'},
 summer:{name:'Fiesta de verano',icon:'🌞'},
 festive:{name:'Fiesta y banderines',icon:'🎉'}
});
function readFestiveSelection(raw){
 const fixed=v=>Object.hasOwn(DINO_FESTIVAL_THEMES,v)?v:'none';
 return {world:fixed(raw?.world),pet:fixed(raw?.pet)};
}
let festiveSelection=readFestiveSelection(null),festivalCalendar=null,festivalAnchor=0,festivalTickAt=0,festivalLoading=null,festivalFetchedAt=0,lastFestivalRender='';
const FEST_DAY_MS=86400000;
function festivalDate(now,zone='UTC'){
 const parts=tz=>Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:tz,calendar:'gregory',numberingSystem:'latn',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).map(({type,value})=>[type,value]));
 let x;try{x=parts(zone);}catch(_){x=parts('UTC');}
 return x.year+'-'+x.month+'-'+x.day;
}
function westernFestivalEaster(y,offset=0){
 const f=Math.floor,a=y%19,b=f(y/100),c=y%100,d=f(b/4),e=b%4,g=f((b-f((b+8)/25)+1)/3),h=(19*a+b-d-g+15)%30,l=(32+2*e+2*f(c/4)-h-c%4)%7,m=f((a+11*h+22*l)/451),v=h+l-7*m+114;
 return new Date(Date.UTC(y,f(v/31)-1,v%31+1+offset)).toISOString().slice(0,10);
}
function dinoFestivalDays(plain,country,national=[]){
 const year=Number(plain.slice(0,4)),items=[];
 function event(id,name,theme,date,before=0,after=0,kind='culture'){
  const stamp=Date.parse(date+'T00:00:00Z');if(!Number.isFinite(stamp))return;
  items.push({id:id+'-'+date,name,theme,date,kind,start:new Date(stamp-before*FEST_DAY_MS).toISOString().slice(0,10),end:new Date(stamp+after*FEST_DAY_MS).toISOString().slice(0,10)});
 }
 for(const y of [year-1,year,year+1]){
  const fixed=(id,name,theme,md,before=0,after=0)=>event(id,name,theme,y+'-'+md,before,after);
  fixed('christmas','Navidad','christmas','12-25',15,5);
  fixed('halloween','Halloween','halloween','10-31',6,1);
  fixed('newyear','Año Nuevo','newyear','01-01',2,2);
  fixed('love','San Valentín','love','02-14',1,0);
  event('spring','Pascua','spring',westernFestivalEaster(y),2,1);
  event('carnival','Carnaval de CapuRex','carnival',westernFestivalEaster(y,-47),3,0,'game');
  if(['ES','MX','AR','CO','PR','UY','PE'].includes(country))fixed('kings','Reyes','christmas','01-06',2,0);
  if(country==='MX')fixed('memorial','Día de Muertos','memorial','11-02',1,0);
  if(country==='ES')fixed('sun','Noche de San Juan','summer','06-23',0,1);
 }
 for(const row of national){
  const name=String(row?.name??'').trim().slice(0,110);
  if(!name||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(row?.date??''))continue;
  const lunar=/lunar new year|chinese new year|春節|春节|설날|тэ́т|tết|ปีใหม่จีน/i.test(name);
  if(items.some(x=>x.date===row.date&&x.kind==='culture'&&(
    x.theme==='christmas'&&/navidad|christmas|natali|no[ëe]l/i.test(name)||
    x.theme==='newyear'&&/new year|año nuevo|nouvel an|ano novo/i.test(name)||
    x.theme==='spring'&&/pascua|easter|pâques/i.test(name)||
    x.id.startsWith('kings-')&&/reyes|epifan/i.test(name)
  )))continue;
  const theme=lunar?'lunar':/carnaval|carnival/i.test(name)?'carnival':/easter|pascua|pâques|viernes santo|good friday/i.test(name)?'spring':/christmas|navidad|natal/i.test(name)?'christmas':'festive';
  event('national-'+items.length,name,theme,row.date,0,0,'public');
 }
 const rank={culture:0,public:1,game:2};
 const today=items.filter(x=>x.start<=plain&&x.end>=plain).sort((a,b)=>rank[a.kind]-rank[b.kind]||a.date.localeCompare(b.date)||a.name.localeCompare(b.name));
 const latest=new Date(Date.parse(plain+'T00:00:00Z')+42*FEST_DAY_MS).toISOString().slice(0,10);
 const upcoming=items.filter(x=>x.start>plain&&x.start<=latest).sort((a,b)=>a.start.localeCompare(b.start)||rank[a.kind]-rank[b.kind]).slice(0,8);
 return {today,upcoming};
}
function activeFestivalInfo(){
 const now=festivalCalendar?festivalAnchor+Math.max(0,weatherTickNow()-festivalTickAt):worldWeatherClock();
 const zone=festivalCalendar?.timeZone??'UTC',date=festivalDate(now,zone);
 return {date,...dinoFestivalDays(date,festivalCalendar?.country,festivalCalendar?.national||[])};
}
function syncFestivalBadge(){
 const button=$('#openDinoFestivals');if(!button)return;
 const info=activeFestivalInfo(),event=info.today[0];
 const theme=event?DINO_FESTIVAL_THEMES[event.theme]:null;
 const icon=$('#dinoFestivalBadgeIcon'),symbol=theme?.icon||'🎉';
 if(icon&&icon.textContent!==symbol)icon.textContent=symbol;
 button.dataset.festivalToday=String(!!event);
 const label=event?'Fiestas: '+event.name:'Fiestas';
 if(button.getAttribute('aria-label')!==label)button.setAttribute('aria-label',label);
 button.title=label;
}
async function loadFestivalCalendar(force=false){
 if(festivalLoading)return festivalLoading;
 if(!force&&festivalCalendar&&Date.now()-festivalFetchedAt<5*60*60*1000)return festivalCalendar;
 const sent=weatherTickNow();
 festivalLoading=(async()=>{try{
  const response=await fetch('/api/festivals/calendar',{cache:'no-store',signal:globalThis.AbortSignal?.timeout?.(8500)});
  if(!response.ok)throw Error('Calendar unavailable');
  const row=await response.json(),received=weatherTickNow();
  if(row.version!==1||!Number.isFinite(row.serverNow)||!Array.isArray(row.national)||typeof row.timeZone!=='string')throw Error('Calendar invalid');
  festivalCalendar=row;festivalTickAt=received;festivalAnchor=row.serverNow+Math.min(1500,(received-sent)/2);
  festivalFetchedAt=Date.now();
 }catch(_){}finally{festivalLoading=null;syncFestivalBadge();if($('#festivalPanel')?.hidden===false)renderDinoFestivals();}return festivalCalendar;})();
 return festivalLoading;
}
function renderDinoFestivals(){
 const status=$('#festivalStatus'),list=$('#festivalEvents'),picks=$('#festivalTheme');
 if(!status||!list||!picks)return;
 const {date,today,upcoming}=activeFestivalInfo();
 const scope=festivalCalendar?.country?countryWorldName(festivalCalendar.country):'Internacional';
 status.textContent=scope+' · '+date.split('-').reverse().join('/')+(festivalCalendar?.coverage?' · Festivos nacionales':' · Celebraciones generales');
 list.replaceChildren();
 for(const event of [...today,...upcoming].slice(0,10)){
  const row=document.createElement('li'),choose=document.createElement('button');
  choose.type='button';choose.textContent=DINO_FESTIVAL_THEMES[event.theme].icon+' '+event.name+' · '+(today.includes(event)?'Activa':event.date.slice(5).split('-').reverse().join('/'));
  choose.addEventListener('click',()=>{picks.value=event.theme;picks.focus();});
  row.append(choose);list.append(row);
 }
 if(!list.children.length){const row=document.createElement('li');row.textContent='No hay celebraciones cercanas. Puedes escoger un adorno igualmente.';list.append(row);}
 const source=$('#festivalSources');if(source)source.hidden=!festivalCalendar?.coverage;
 const summary=$('#festivalSelected');
 if(summary)summary.textContent='Escenario: '+DINO_FESTIVAL_THEMES[festiveSelection.world].name+' · Dino: '+DINO_FESTIVAL_THEMES[festiveSelection.pet].name;
}
function openFestivalPanel(){
 closeNeedsPanel();const panel=$('#festivalPanel');if(!panel)return;
 const picks=$('#festivalTheme');if(picks&&!picks.options.length){
  for(const [value,name] of Object.entries(DINO_FESTIVAL_THEMES)){const option=document.createElement('option');option.value=value;option.textContent=name.icon+' '+name.name;picks.append(option);}
 }
 const now=activeFestivalInfo().today[0];
 if(picks)picks.value=now?.theme??(festiveSelection.world!=='none'?festiveSelection.world:festiveSelection.pet);
 panel.hidden=false;renderDinoFestivals();syncTelegramBackButton();loadFestivalCalendar();
}
function closeFestivalPanel(){const p=$('#festivalPanel');if(p)p.hidden=true;syncTelegramBackButton();}
function chooseFestivalDecoration(kind){
 const theme=$('#festivalTheme')?.value??'none';
 const changes=kind==='both'?{world:theme,pet:theme}:kind==='none'?{world:'none',pet:'none'}:{[kind]:theme};
 festiveSelection=readFestiveSelection({...festiveSelection,...changes});
 refreshFestiveDecor(sceneRef,festiveSelection);saveProgress();renderDinoFestivals();
 toast(theme==='none'||kind==='none'?'🌿 Adornos quitados.':'🎉 Adornos guardados para tu partida.');
}

function petFeeling(m,life,{sleep=false,comfort=false,bored=false}={}){
 if(sleep)return ['Dormido','💤'];
 if(life.sick)return life.treated?['Recuperándose','🤍']:['Enfermo','🤒'];
 if(m.happiness<19&&!comfort)return ['Llorando','😢'];
 if(m.thirst<23)return ['Sediento','💧'];
 if(m.hunger<23)return ['Hambriento','🍎'];
 if(m.energy<20)return ['Agotado','😴'];
 if(m.happiness<42&&!comfort)return ['Triste','🥺'];
 if(bored&&!comfort)return ['Aburrido','😔'];
 if(comfort)return ['Feliz','😊'];
 if(m.clean<40)return ['Sucio','🫧'];
 if(m.happiness>78)return ['Feliz','😊'];
 return ['Contento','🌿'];
}
function choosePetIntent(m,life,{indoors=false,water=false,friend=false,curious=false,roll=.5}={}){
 if(life.sick)return indoors?'recover':'cough';
 if(m.thirst<38&&water)return 'find-water';
 if(m.energy<27)return 'rest';
 if(m.happiness<24)return 'console';
 if(m.clean<39)return 'shake';
 if(m.hunger<32)return 'hungry';
 if(m.happiness<66)return friend?'invite':'console';
 if(life.bond>44&&roll<.22)return life.favorite==='play'?'invite':'affection';
 if(friend&&roll<.4)return 'greet';
 if(curious&&roll<.58)return 'explore';
 return roll<.84?'delight':'observe';
}
const CARE_DAY_MS=86400000,CARE_DAYS_MAX=7;
const REUNION_MIN_AWAY=6*60000,REUNION_COOLDOWN=45*60000;
const REUNION_MOMENTS=Object.freeze({
 ball:{pose:'dino-hello',line:'¿Te acuerdas de la pelota? La he guardado cerca.',prop:true},
 butterfly:{pose:'dino-hello',line:'Me gustó aquel paseo para ver mariposas.'},
 rain:{pose:'dino-affection',line:'Me acuerdo de aquel rato escuchando la lluvia contigo.'},
 play:{pose:'dino-hello',line:'Me quedé con ganas de volver a jugar contigo.'},
 pet:{pose:'dino-affection',line:'Me gustó mucho cuando me acariciaste.'},
 wash:{pose:'dino-hello',line:'Me acuerdo del chapuzón que me diste.'},
 eat:{pose:'dino-hello',line:'Todavía me acuerdo de aquella manzana.'},
 drink:{pose:'dino-hello',line:'El otro día me trajiste agua. Gracias.'},
 sleep:{pose:'dino-affection',line:'Me gustó que me acompañaras hasta mi cama.'},
 cleanHome:{pose:'dino-hello',line:'Gracias por dejar mi rincón limpio.'},
 medicine:{pose:'dino-affection',line:'Me acuerdo de cómo me cuidaste.'}
});
let openingReunionAway=0;
const CARE_MEMORY_BITS=Object.freeze({pet:1,play:2,wash:4,eat:8,drink:16,sleep:32,cleanHome:64,medicine:128});
const CARE_MEMORY_WORDS={pet:'me diste mimos',play:'jugamos juntos',wash:'me diste un buen baño',eat:'me diste una manzana',drink:'me diste agua fresca',sleep:'me acompañaste a dormir',cleanHome:'me limpiaste la casa',medicine:'me cuidaste cuando me encontraba mal'};
function careCalendarDay(now=Date.now()){
 const d=new Date(now);
 return Math.floor(Date.UTC(d.getFullYear(),d.getMonth(),d.getDate())/CARE_DAY_MS);
}
const DINO_HABITS=Object.freeze({
 ball:{bit:1,icon:'⚽',line:'Le encanta jugar a la pelota contigo.'},
 play:{bit:2,icon:'🎾',line:'Le encanta inventar juegos contigo.'},
 pet:{bit:4,icon:'💚',line:'Uno de sus momentos favoritos son tus mimos.'},
 butterfly:{bit:8,icon:'🦋',line:'Le gusta que lo acompañes a ver mariposas.'},
 rain:{bit:16,icon:'🌧️',line:'Le gusta arroparse y escuchar la lluvia contigo.'}
});
function dinoHabitPreference(days,previous,today){
 const scores=Object.entries(DINO_HABITS).map(([kind,{bit}])=>{
  let count=0,score=0;
  for(const [day,flags] of days)if(flags&bit){count++;score+=today-day<7?2:1;}
  return {kind,count,score};
 });
 const old=scores.find(k=>k.kind===previous&&k.count>=2);
 const contenders=scores.filter(k=>k.count>=3).sort((a,b)=>b.score-a.score);
 const first=contenders[0];
 if(old)return first&&first.kind!==old.kind&&first.score>=old.score+2?first.kind:old.kind;
 return first&&(!contenders[1]||first.score>contenders[1].score)?first.kind:null;
}
function readDinoHabits(raw,today,moment=null){
 const byDay=new Map(),add=(day,mask)=>{
  if(Number.isInteger(day)&&Number.isInteger(mask)&&day<=today&&day>=today-13&&mask>0&&mask<=31)byDay.set(day,(byDay.get(day)??0)|mask);
 };
 if(Array.isArray(raw?.habitDays)){
  for(const pair of raw.habitDays.slice(0,40)){if(Array.isArray(pair))add(pair[0],pair[1]);}
 }else{
  // Older saves only identify ordinary play and mimos. Do not invent a ball habit.
  for(const pair of Array.isArray(raw?.days)?raw.days.slice(0,32):[]){
   if(!Array.isArray(pair)||!Number.isInteger(pair[1])||pair[1]<1||pair[1]>255)continue;
   const [day,mask]=pair,ball=moment?.kind==='ball'&&day===careCalendarDay(moment.at);
   add(day,(mask&CARE_MEMORY_BITS.pet?DINO_HABITS.pet.bit:0)|(mask&CARE_MEMORY_BITS.play?(ball?DINO_HABITS.ball.bit:DINO_HABITS.play.bit):0));
  }
 }
 const habitDays=[...byDay].sort((a,b)=>a[0]-b[0]);
 return {habitDays,habitChoice:dinoHabitPreference(habitDays,raw?.habitChoice,today)};
}
function rememberDinoHabit(memory,kind,today){
 if(!Object.hasOwn(DINO_HABITS,kind))return memory;
 const {habitDays,habitChoice}=readDinoHabits(memory,today,memory.moment);
 const bit=DINO_HABITS[kind].bit,old=habitDays.at(-1);
 if(old?.[0]===today)old[1]|=bit;else habitDays.push([today,bit]);
 return {...memory,habitDays,habitChoice:dinoHabitPreference(habitDays,habitChoice,today)};
}
function favoriteDinoHabit(now=Date.now()){
 return readDinoHabits(careMemory,careCalendarDay(now),careMemory.moment).habitChoice;
}
function renderDinoBond(){
 const node=$('#dinoBondText');if(!node)return;
 const favorite=favoriteDinoHabit(),choice=favorite?DINO_HABITS[favorite]:null;
 const line=choice?choice.icon+' '+choice.line:'Dino va descubriendo sus gustos con lo que hacéis juntos en días distintos.';
 if(node.textContent!==line)node.textContent=line;
}
const DINO_ALBUM=Object.freeze({
 ball:{bit:1,icon:'⚽',line:'Jugasteis a la pelota.'},
 play:{bit:2,icon:'🎾',line:'Compartisteis un rato de juego.'},
 pet:{bit:4,icon:'💚',line:'Un rato tranquilo de mimos.'},
 butterfly:{bit:8,icon:'🦋',line:'Fuisteis a ver las mariposas.'},
 rain:{bit:16,icon:'🌧️',line:'Os arropasteis mientras llovía.'},
 shelter:{bit:32,icon:'🏡',line:'Volvisteis juntos al refugio para resguardaros.'}
});
const DINO_ALBUM_STAGES=['Bebé','Joven','Adulto','Anciano'];
const DINO_ALBUM_MILESTONE_TEXT=['Dino pasó a su etapa juvenil.','Dino llegó a la edad adulta.','Dino entró en su etapa anciana.'];
const DINO_POSTCARD_ROUTES=Object.freeze({
 aguas:{name:'Entre aguas',icon:'💧',stops:['lake','river','shared-plaza']},
 altura:{name:'Camino de las alturas',icon:'🌄',stops:['hills','canyon','lookout']},
 antiguo:{name:'Secretos del valle',icon:'🔎',stops:['forest','canyon','caves']},
 fuego:{name:'De la roca al cristal',icon:'🌋',stops:['lookout','lava','caves']},
 oeste:{name:'Paseo por el oeste',icon:'🦋',stops:['road-left-park','road-left-memorial','road-left-butterfly']},
 este:{name:'Paseo por el este',icon:'🧺',stops:['road-right-gym','road-right-water','road-right-picnic']}
});
const DINO_POSTCARD_NOTES=Object.freeze({
 lake:'El reflejo del lago',river:'El agua entre las piedras','shared-plaza':'Un respiro junto a la fuente',
 hills:'La subida de Luna',canyon:'Las capas del Cañón Rojo',lookout:'La silueta del volcán',
 forest:'Bajo las copas antiguas',caves:'Las luces de la gruta',lava:'La roca que dejó la lava',
 'road-left-park':'Helechos gigantes','road-left-memorial':'Flores para recordar','road-left-butterfly':'Alas entre las flores',
 'road-right-gym':'El circuito de troncos','road-right-water':'Un chapuzón en el parque','road-right-picnic':'A la sombra del roble'
});
const DINO_ALBUM_KEEP=24;
const DINO_ALBUM_NEIGHBOR_KEEP=16;
function readDinoPlaceVisits(raw,today){
 const valid={};
 for(const key of Object.keys(DINO_TRAVEL_BOOK)){
  const day=raw?.[key];if(Number.isSafeInteger(day)&&day>0&&day<=today)valid[key]=day;
 }
 return valid;
}
function writeDinoPlaceVisit(memory,key,today){
 if(!Object.hasOwn(DINO_TRAVEL_BOOK,key)||!Number.isSafeInteger(today)||today<=0)return memory;
 const checked=readDinoPlaceVisits(memory.albumPlaces,today);
 if(checked[key])return memory;
 return {...memory,albumPlaces:{...checked,[key]:today}};
}
const ROAD_CHALLENGES=Object.freeze({
 gym:{place:'road-right-gym',icon:'🪵',name:'Salto de troncos',detail:'Salta cuando el marcador entre en la franja verde. Acierta 3 de 4.'},
 butterfly:{place:'road-left-butterfly',icon:'🦋',name:'Escondite de mariposas',detail:'Mira en qué flores se posan las mariposas y tócalas en el mismo orden.'},
 water:{place:'road-right-water',icon:'💧',name:'Canales de agua',detail:'Gira los canales para unir la fuente de arriba a la izquierda con la charca de abajo a la derecha. Hay 3 circuitos, sin cronómetro.'}
});
const WATER_BOARD_SOLUTIONS=Object.freeze([
 Object.freeze([10,12,5,6,3,12,9,10,3]),
 Object.freeze([12,3,9,5,10,12,3,10,10]),
 Object.freeze([10,10,12,5,6,9,6,3,10])
]);
const WATER_PIPE_ARMS=Object.freeze([[1,32,0,'arriba'],[2,64,32,'derecha'],[4,32,64,'abajo'],[8,0,32,'izquierda']]);
function rotateWaterPipe(mask,turns=1){
 for(let i=0;i<turns%4;i++)mask=((mask<<1)&15)|(mask>>3);
 return mask;
}
function waterPipeFlow(board){
 if(!Array.isArray(board)||board.length!==9)return {wet:[],solved:false,inlet:false,outlet:false};
 const inlet=!!(board[0]&9),outlet=!!(board[8]&6);
 if(!inlet)return {wet:[],solved:false,inlet,outlet};
 const wet=new Set([0]),queue=[0];
 for(let i=0;i<queue.length;i++){
  const pos=queue[i],mask=board[pos],col=pos%3,row=Math.floor(pos/3);
  const links=[[1,row>0?pos-3:-1,4],[2,col<2?pos+1:-1,8],[4,row<2?pos+3:-1,1],[8,col>0?pos-1:-1,2]];
  for(const [arm,other,opposite] of links)if((mask&arm)&&other>=0&&!wet.has(other)&&(board[other]&opposite)){
   wet.add(other);queue.push(other);
  }
 }
 return {wet:[...wet],solved:wet.has(8)&&outlet,inlet,outlet};
}
function newWaterBoard(round,rng=Math.random){
 const source=WATER_BOARD_SOLUTIONS[round]??WATER_BOARD_SOLUTIONS[0];
 const board=source.map(p=>rotateWaterPipe(p,Math.min(3,Math.max(0,Math.floor(rng()*4)))));
 // Always begin unsolved, even if a shuffle happened to preserve a valid route.
 if(waterPipeFlow(board).solved){
  for(let i=0;i<board.length;i++){
   const before=board[i];for(let turn=1;turn<4;turn++){
    board[i]=rotateWaterPipe(before,turn);if(!waterPipeFlow(board).solved)return board;
   }board[i]=before;
  }
 }
 return board;
}
function pipeSvg(ns='http://www.w3.org/2000/svg'){
 const el=document.createElementNS(ns,'svg');el.setAttribute('viewBox','0 0 64 64');
 el.setAttribute('aria-hidden','true');el.setAttribute('focusable','false');
 for(const [name,width] of [['edge',24],['case',17],['water',9]]){
  const line=document.createElementNS(ns,'path');line.setAttribute('class','water-pipe-'+name);line.setAttribute('stroke-width',String(width));line.setAttribute('fill','none');el.append(line);
 }
 return el;
}

function roadDiscoveryBit(kind){return kind==='gym'?1:kind==='butterfly'?2:kind==='water'?4:0;}
function readRoadChallengeAlbum(raw,today=postcardDay()){
 const records=new Map();
 for(const row of (Array.isArray(raw)?raw:[]).slice(-80)){
  if(!Array.isArray(row)||row.length!==3)continue;
  const [day,kind,best]=row,max=kind==='gym'?4:roadDiscoveryBit(kind)?3:0;
  if(!Number.isSafeInteger(day)||day<today-23||day>today||typeof kind!=='string'||!Object.hasOwn(ROAD_CHALLENGES,kind)||
   !Number.isInteger(best)||best<3||best>max)continue;
  const key=day+':'+kind;
  records.set(key,[day,kind,Math.max(records.get(key)?.[2]??0,best)]);
 }
 return [...records.values()].sort((a,b)=>a[0]-b[0]||a[1].localeCompare(b[1]));
}
function roadGymMeter(elapsed,attempt=0){
 const span=[1760,1620,1490,1360][attempt]??1360;
 const t=(Math.max(0,elapsed)%span)/span;
 return t<.5?t*2:2-t*2;
}
function roadGymHit(progress){return Number.isFinite(progress)&&progress>=.43&&progress<=.71;}
function roadFlowerSequence(count,rng=Math.random){
 const left=[0,1,2,3,4,5,6,7,8],result=[];
 for(let i=0;i<Math.max(0,Math.min(9,count));i++)result.push(left.splice(Math.min(left.length-1,Math.floor(rng()*left.length)),1)[0]);
 return result;
}

function readDinoAlbum(raw,today,habits=[]){
 const validDay=day=>Number.isSafeInteger(day)&&day>0&&day<=today;
 const found=new Map(),rows=Array.isArray(raw?.albumDays)?raw.albumDays:habits;
 for(const entry of rows.slice(0,48)){
  if(!Array.isArray(entry)||!validDay(entry[0])||!Number.isInteger(entry[1])||entry[1]<1||entry[1]>63)continue;
  found.set(entry[0],(found.get(entry[0])??0)|entry[1]);
 }
 const albumDays=[...found].sort((a,b)=>a[0]-b[0]).slice(-DINO_ALBUM_KEEP);
 const postcardAlbum=readPostcardAlbum(raw?.postcardAlbum),roadChallengeAlbum=readRoadChallengeAlbum(raw?.roadChallengeAlbum);
 const postcardCollection=readPostcardCollection(raw?.postcardCollection,postcardAlbum);
 const roadDiscoveries=(Number.isInteger(raw?.roadDiscoveries)?raw.roadDiscoveries&7:0)|roadChallengeAlbum.reduce((bits,row)=>bits|roadDiscoveryBit(row[1]),0);
 const guests=new Map();
 for(const entry of (Array.isArray(raw?.albumNeighbors)?raw.albumNeighbors:[]).slice(0,48)){
  if(!Array.isArray(entry)||!validDay(entry[0])||!Number.isInteger(entry[1])||entry[1]<1||entry[1]>=(1<<(DINO_NEIGHBOR_NAMES.length*2)))continue;
  guests.set(entry[0],(guests.get(entry[0])??0)|entry[1]);
 }
 const albumNeighbors=[...guests].sort((a,b)=>a[0]-b[0]).slice(-DINO_ALBUM_NEIGHBOR_KEEP);
 const albumPlaces=raw?.albumPlaces?readDinoPlaceVisits(raw.albumPlaces,today):null;
 const albumFirefly=validDay(raw?.albumFirefly)?raw.albumFirefly:null,albumLakeStone=validDay(raw?.albumLakeStone)?raw.albumLakeStone:null,albumCrystal=validDay(raw?.albumCrystal)?raw.albumCrystal:null,albumLunaRace=validDay(raw?.albumLunaRace)?raw.albumLunaRace:null,albumFossils=validDay(raw?.albumFossils)?raw.albumFossils:null,albumCoopFossils=validDay(raw?.albumCoopFossils)?raw.albumCoopFossils:null;
 const albumObsidian=validDay(raw?.albumObsidian)?raw.albumObsidian:null,albumHerd=validDay(raw?.albumHerd)?raw.albumHerd:null,albumPteroTrail=validDay(raw?.albumPteroTrail)?raw.albumPteroTrail:null;
 const albumMudTrail=validDay(raw?.albumMudTrail)?raw.albumMudTrail:null;
 const albumGardenNook=validDay(raw?.albumGardenNook)?raw.albumGardenNook:null;
 const planted=raw?.homeTreeAt,homeTreeAt=Number.isSafeInteger(planted)&&planted>=946684800000&&careCalendarDay(planted)<=today?planted:null;
 const stage=raw?.albumAge,marks=raw?.albumMilestones;
 const albumMilestones=Array.from({length:3},(_,i)=>validDay(marks?.[i])?marks[i]:null);
 return {albumDays,albumMilestones,...(readWaterCheckpoint(raw?.roadWaterCheckpoint)?{roadWaterCheckpoint:readWaterCheckpoint(raw.roadWaterCheckpoint)}:{}),...(Object.keys(postcardCollection).length?{postcardCollection}:{}),...(roadDiscoveries?{roadDiscoveries}:{}),...(roadChallengeAlbum.length?{roadChallengeAlbum}:{}),...(postcardAlbum.length?{postcardAlbum}:{}),...(albumNeighbors.length?{albumNeighbors}:{}),...(albumPlaces&&Object.keys(albumPlaces).length?{albumPlaces}:{}),...(albumFirefly?{albumFirefly}:{}),...(albumLakeStone?{albumLakeStone}:{}),...(albumCrystal?{albumCrystal}:{}),...(albumLunaRace?{albumLunaRace}:{}),...(albumFossils?{albumFossils}:{}),...(albumCoopFossils?{albumCoopFossils}:{}),...(albumObsidian?{albumObsidian}:{}),...(albumHerd?{albumHerd,...(raw.albumHerdLook===true?{albumHerdLook:true}:{})}:{}),...(albumPteroTrail?{albumPteroTrail}:{}),...(homeTreeAt?{homeTreeAt}:{}),...(albumMudTrail?{albumMudTrail}:{}),...(albumGardenNook?{albumGardenNook}:{}),albumAge:Number.isInteger(stage)&&stage>=0&&stage<=3?stage:null};
}
function writeDinoAlbumMoment(memory,kind,today){
 if(!Object.hasOwn(DINO_ALBUM,kind))return memory;
 const album=readDinoAlbum(memory,today,memory.habitDays),day=album.albumDays.at(-1),flag=DINO_ALBUM[kind].bit;
 if(day?.[0]===today)day[1]|=flag;else album.albumDays.push([today,flag]);
 album.albumDays=album.albumDays.slice(-DINO_ALBUM_KEEP);
 return {...memory,...album};
}
function writeNeighborAlbumMoment(memory,kind,neighbor,today){
 const index=DINO_NEIGHBOR_NAMES.indexOf(neighbor);
 if(index<0||!['ball','play'].includes(kind))return memory;
 const album=readDinoAlbum(memory,today,memory.habitDays),days=album.albumNeighbors??[];
 const flag=1<<(index*2+(kind==='play'?1:0)),last=days.at(-1);
 if(last?.[0]===today)last[1]|=flag;else days.push([today,flag]);
 return {...memory,...album,albumNeighbors:days.slice(-DINO_ALBUM_NEIGHBOR_KEEP)};
}
function writeDinoAlbumStage(memory,stage,today){
 const id=DINO_ALBUM_STAGES.indexOf(stage);if(id<0)return memory;
 const album=readDinoAlbum(memory,today,memory.habitDays),prior=album.albumAge;
 if(id>0&&prior!==null&&id>prior&&album.albumMilestones[id-1]===null)album.albumMilestones[id-1]=today;
 album.albumAge=prior===null?id:Math.max(prior,id);
 return {...memory,...album};
}
function dinoAlbumRows(memory,today,{neighborDetail=true,showPlaces=true}={}){
 const a=readDinoAlbum(memory,today,memory.habitDays);
 const rows=new Map();
 for(const [day,bits] of a.albumDays)rows.set(day,Object.entries(DINO_ALBUM).filter(([,v])=>bits&v.bit).map(([id,v])=>({id,icon:v.icon,line:v.line})));
 for(const [day,bits] of a.albumNeighbors??[]){
  const list=rows.get(day)??[];
  DINO_NEIGHBOR_NAMES.forEach((name,index)=>{
   for(const [mode,offset,verb] of [['ball',0,'Pelota'],['play',1,'Saltos']]){
    if(!(bits&(1<<(index*2+offset))))continue;
    const type=DINO_ALBUM[mode];
    if(neighborDetail)list.push({id:'vecino-'+name.toLowerCase()+'-'+mode,icon:type.icon,line:verb+' con '+name+'.'});
    else if(!list.some(row=>row.id===mode))list.push({id:mode,icon:type.icon,line:type.line});
   }
  });
  rows.set(day,list);
 }
 if(showPlaces)for(const [key,day] of Object.entries(a.albumPlaces??{})){
  const list=rows.get(day)??[],[icon,name]=DINO_TRAVEL_BOOK[key];
  list.push({id:'viaje-'+key,icon,line:'Primera visita: '+name+'.'});rows.set(day,list);
 }
 if(showPlaces&&a.albumFirefly){
  const day=a.albumFirefly,list=rows.get(day)??[];
  list.push({id:'fireflies',icon:'✨',line:'Visteis luciérnagas en el Bosque Antiguo.'});rows.set(day,list);
 }
 if(showPlaces&&a.albumLakeStone){
  const day=a.albumLakeStone,list=rows.get(day)??[];
  list.push({id:'lake-stone',icon:'💧',line:'Hicisteis rebotar una piedra en el Lago de los Juncos.'});rows.set(day,list);
 }
 if(showPlaces&&a.albumCrystal){
  const day=a.albumCrystal,list=rows.get(day)??[];
  list.push({id:'cave-crystals',icon:'💎',line:'Repetisteis la secuencia de las Grutas Cristalinas.'});rows.set(day,list);
 }
 if(showPlaces&&a.albumLunaRace){
  const day=a.albumLunaRace,list=rows.get(day)??[];
  list.push({id:'race-luna',icon:'🏁',line:'Terminasteis una carrera con Luna en las Colinas Doradas.'});rows.set(day,list);
 }
 if(showPlaces&&a.albumFossils){
  const day=a.albumFossils,list=rows.get(day)??[];
  list.push({id:'canyon-fossils',icon:'🐚',line:'Encontrasteis tres fósiles en el Cañón Rojo.'});rows.set(day,list);
 }
 if(showPlaces&&a.albumCoopFossils){
  const day=a.albumCoopFossils,list=rows.get(day)??[];
  list.push({id:'canyon-fossils-together',icon:'🤝',line:'Compartisteis una excavación online en el Cañón Rojo.'});rows.set(day,list);
 }
 if(showPlaces&&a.albumObsidian){
  const day=a.albumObsidian,list=rows.get(day)??[];
  list.push({id:'volcano-obsidian',icon:'🪨',line:'Encontrasteis obsidiana en la Cueva de Lava.'});rows.set(day,list);
 }
 if(showPlaces&&a.albumHerd){
  const day=a.albumHerd,list=rows.get(day)??[];
  list.push({id:'lake-brachiosaurs',icon:'🦕',line:a.albumHerdLook?'Os quedasteis juntos mirando a la manada en el Lago de los Juncos.':'Visteis a la manada beber en el Lago de los Juncos.'});rows.set(day,list);
 }
 if(showPlaces&&a.albumPteroTrail){
  const day=a.albumPteroTrail,list=rows.get(day)??[];
  list.push({id:'pterosaur-hidden-pool',icon:'🌿',line:'Un pterosaurio os guio hasta la Poza Escondida.'});rows.set(day,list);
 }
 if(showPlaces&&a.homeTreeAt){
  const day=careCalendarDay(a.homeTreeAt),list=rows.get(day)??[];
  list.push({id:'shelter-first-tree',icon:'🌱',line:'Plantasteis vuestro primer árbol junto al refugio.'});rows.set(day,list);
 }
 if(showPlaces&&a.albumMudTrail){
  const day=a.albumMudTrail,list=rows.get(day)??[];
  list.push({id:'forest-mud-trail',icon:'🐾',line:'Seguisteis un rastro en el barro hasta unas bayas silvestres.'});rows.set(day,list);
 }
 if(showPlaces&&a.albumGardenNook){
  const day=a.albumGardenNook,list=rows.get(day)??[];
  list.push({id:'shelter-garden-nook',icon:'💚',line:'Dino os hizo sitio en su rincón favorito del jardín.'});rows.set(day,list);
 }
 if(showPlaces)for(const [day,id,mask] of a.postcardAlbum??[]){
  if(mask!==7)continue;const route=DINO_POSTCARD_ROUTES[id],list=rows.get(day)??[];
  list.push({id:'postcard-'+id,icon:'📮',line:'Completasteis la ruta de postales «'+route.name+'».'});rows.set(day,list);
 }
 if(showPlaces)for(const [day,id,best] of a.roadChallengeAlbum??[]){
  const game=ROAD_CHALLENGES[id],list=rows.get(day)??[];
  list.push({id:'road-challenge-'+id,icon:game.icon,line:id==='gym'?'Superasteis el Salto de troncos en el Gimnasio de Troncos.':(id==='water'?'Llevasteis el agua hasta las tres charcas en el Parque del Agua.':'Completasteis las tres rondas del Escondite de mariposas.')});rows.set(day,list);
 }
 a.albumMilestones.forEach((day,i)=>{if(!day)return;const list=rows.get(day)??[];list.push({id:'age-'+(i+1),icon:'🎂',line:DINO_ALBUM_MILESTONE_TEXT[i]});rows.set(day,list);});
 return [...rows].sort((a,b)=>b[0]-a[0]);
}
function renderDinoAlbum(){
 const details=$('#dinoAlbum'),container=$('#dinoAlbumEntries');if(!details?.open||!container)return;
 renderPostcardGallery();
 const rows=dinoAlbumRows(careMemory,careCalendarDay());
 const sig=JSON.stringify(rows);if(container.dataset.signature===sig)return;container.dataset.signature=sig;
 container.replaceChildren();
 if(!rows.length){const empty=document.createElement('p');empty.className='dino-festival-context';empty.textContent='Aquí aparecerán los momentos que compartas con Dino.';container.append(empty);return;}
 const format=new Intl.DateTimeFormat('es',{dateStyle:'long',timeZone:'UTC'});
 for(const [day,moments] of rows){
  const block=document.createElement('div'),date=document.createElement('time'),list=document.createElement('ul');
  const stamp=new Date(day*CARE_DAY_MS);
  block.className='dino-album-day';date.dateTime=stamp.toISOString().slice(0,10);date.textContent=format.format(stamp);block.append(date,list);
  for(const entry of moments){
   const li=document.createElement('li'),icon=document.createElement('span'),line=document.createElement('span');
   li.dataset.memory=entry.id;icon.setAttribute('aria-hidden','true');icon.textContent=entry.icon;line.textContent=entry.line;li.append(icon,line);list.append(li);
  }
  container.append(block);
 }
}
function readCareMemory(raw,today=careCalendarDay(),now=Date.now()){
 const days=new Map();
 for(const entry of (Array.isArray(raw?.days)?raw.days.slice(0,32):[])){
  if(!Array.isArray(entry)||!Number.isInteger(entry[0])||!Number.isInteger(entry[1]))continue;
  const [day,mask]=entry;
  if(day<today-(CARE_DAYS_MAX-1)||day>today||mask<1||mask>255)continue;
  days.set(day,(days.get(day)??0)|mask);
 }
 const greeted=raw?.greeted;
 const x=raw?.moment,seen=Number(raw?.lastReunionAt)||0;
 const moment=x&&Object.hasOwn(REUNION_MOMENTS,x.kind)&&Number.isSafeInteger(x.at)&&x.at<=now&&x.at>=now-CARE_DAYS_MAX*CARE_DAY_MS?{kind:x.kind,at:x.at}:null;
 const habits=readDinoHabits(raw,today,moment);
 return {days:[...days].sort((a,b)=>a[0]-b[0]),greeted:Number.isInteger(greeted)&&greeted>=today-6&&greeted<=today?greeted:null,moment,...habits,...readDinoAlbum(raw,today,habits.habitDays),lastReunionAt:seen>0&&seen<=now&&seen>=now-CARE_DAY_MS?seen:0};
}
function careMemoryWithAction(raw,kind,today){
 const memory=readCareMemory(raw,today),flag=CARE_MEMORY_BITS[kind];
 if(!Object.hasOwn(CARE_MEMORY_BITS,kind)||!flag)return memory;
 const last=memory.days.at(-1);
 if(last?.[0]===today)last[1]|=flag;else memory.days.push([today,flag]);
 return memory;
}
const VALLEY_ACTIVITY_LIMIT=24;
let valleyGuide=readValleyGuide(null);
let valleyRenderedPlan=null;
function readValleyGuide(raw){
 const validKey=k=>typeof k==='string'&&/^(?:place|try|care|meet)-[a-z][a-z-]{0,40}$/.test(k);
 const safeDay=d=>Number.isSafeInteger(d)&&d>0&&d<=careCalendarDay();
 const recent=Array.isArray(raw?.recent)?raw.recent.filter(e=>validKey(e?.key)&&safeDay(e.day)&&['skip','done'].includes(e.result)).slice(-VALLEY_ACTIVITY_LIMIT):[];
 const choice=validKey(raw?.choice?.key)&&safeDay(raw.choice.day)?{key:raw.choice.key,day:raw.choice.day}:null;
 const encounters={};
 if(raw?.encounters&&typeof raw.encounters==='object')for(const [name,e] of Object.entries(raw.encounters).slice(0,14)){
  if(!/^[A-Za-zÁÉÍÓÚáéíóúÑñ]{2,18}$/.test(name)||!safeDay(e?.day))continue;
  const count=x=>Math.max(0,Math.min(50,Math.trunc(Number(x)||0)));
  encounters[name]={day:e.day,ball:count(e.ball),play:count(e.play)};
 }
 return {recent,choice,encounters};
}
function valleyRecordGame(name,mode){
 const day=careCalendarDay(),old=Object.hasOwn(valleyGuide.encounters,name)?valleyGuide.encounters[name]:{ball:0,play:0};
 if(mode==='ball'||mode==='play')valleyGuide.encounters[name]={...old,day,[mode]:Math.min(50,old[mode]+1)};
}
function valleyNeighborFavorite(neighbor){
 const e=Object.hasOwn(valleyGuide.encounters,neighbor.name)?valleyGuide.encounters[neighbor.name]:null;
 if(e?.ball>e?.play)return 'ball';
 if(e?.play>e?.ball)return 'play';
 return neighbor.sharedGame?.[0]==='b'?'ball':neighbor.sharedGame?.[0]==='p'?'play':null;
}
function valleyNeighborLine(n,kind,{wet,dark}){
 if(!['near','greet'].includes(kind))return null;
 const history=Object.hasOwn(valleyGuide.encounters,n.name)?valleyGuide.encounters[n.name]:null,mode=valleyNeighborFavorite(n);
 if(wet&&mode)return 'Hoy espero a que escampe. Después me apetece '+(mode==='ball'?'otra ronda de pases.':'jugar a los saltos contigo.');
 if(dark&&n.name==='Brisa')return 'Cuando está oscuro se distinguen mejor las luces de las grutas.';
 if(!mode||!history||history.day>=careCalendarDay()||n.sharedGreetingShown)return null;
 return mode==='ball'?'¡Cuánto tiempo, {pet}! ¿Preparamos una revancha con la pelota?':'¡{pet}! A ver si hoy consigo copiar todos tus saltos. ¿Jugamos?';
}
function valleyCandidateList({x=0,inside=false,sleep=false,thirst=100,energy=100,weather=null,isDay=null,visits={},memory={},neighbors=[],sick=false}={}){
 if(sleep)return [{key:'care-wake',mode:'wake',label:'Despertar a Dino',line:'Está durmiendo en su refugio. Si te apetece salir, descansa o despiértalo primero.',rank:0}];
 if(thirst<34)return [{key:'care-water',mode:'water',label:'Ir a beber',line:inside?'El cuenco del refugio está a mano.':'Dino tiene sed. Busca el punto de agua más cercano.',rank:0}];
 if(energy<24)return [{key:'care-rest',mode:'rest',label:inside?'Descansar':'Ir al refugio',line:'A Dino le vendría bien descansar antes de una aventura larga.',rank:0}];
 const count=Object.keys(visits).length,insideCost=inside?200:0,wet=dinoRainNow(weather),choices=[];
 for(const point of DINO_DESTINATIONS){
  if(visits[point.key]||point.key==='valley'||point.key==='lava'&&count<4)continue;
  const distance=Math.abs(point.x-x);
  choices.push({key:'place-'+point.key,mode:'place',id:point.key,label:'Ir a '+point.title,
   line:(wet?'Cuando te apetezca salir, aún os queda por conocer ':'Todavía no habéis visitado ')+point.title+'.',
   rank:300+distance+insideCost+(wet?2600:0)-(point.key==='shared-plaza'?135:0)});
 }
 if(!sick)for(const guide of DINO_MAP_GUIDE){
  if(memory[guide.memory]||activitySkyBlock(guide.key,isDay,weather)||guide.key==='fireflies'&&isDay!==false||
   guide.key==='stones'&&isDay!==true||
   count<2&&Math.abs(guide.x-x)>1700)continue;
  const distance=Math.abs(guide.x-x);
  choices.push({key:'try-'+guide.key,mode:'activity',id:guide.key,label:guide.title,
   line:(guide.key==='mudtracks'?'La lluvia ha dejado huellas frescas en el bosque.':guide.key==='fireflies'?'Es de noche: en el bosque pueden verse luciérnagas.':'En '+guide.area+' hay algo que aún no está en vuestro álbum.'),rank:470+distance+insideCost});
 }
 if(!inside&&!wet&&!sick&&isDay!==false)for(const n of neighbors){
  if(!n?.name||!n.favorite||!['ball','play'].includes(n.favorite))continue;
  choices.push({key:'meet-'+n.name.toLowerCase(),mode:'neighbor',id:n.name,game:n.favorite,label:n.favorite==='ball'?'Jugar a la pelota':'Jugar a los saltos',
   line:n.name+' recuerda cómo jugasteis. Si os apetece, podéis echar otra ronda.',
   rank:100+Math.abs(n.x-x)+((n.daysAgo??0)>0?0:1700)});
 }
 return choices;
}
function currentValleyChoices(){
 if(!player?.active||!sceneRef)return [];
 const day=careCalendarDay(),here=activeMapZone(player.x);
 const neighbors=npcs.filter(n=>neighborRematchReady(n,player.x,sceneRef.time.now)&&activeMapZone(n.obj.x)===here)
  .map(n=>({name:n.name,x:n.obj.x,favorite:valleyNeighborFavorite(n),daysAgo:day-(valleyGuide.encounters[n.name]?.day??day)}));
 return valleyCandidateList({x:homeInside?HOME_DOOR_X:player.x,inside:homeInside,sleep:isSleeping,thirst:meters.thirst,energy:meters.energy,
  weather:localWeather,isDay:worldSceneLight?.isDay,visits:careMemory.albumPlaces??{},memory:careMemory,neighbors,sick:petLife.sick});
}
function pickValleyChoice(choices,ledger=valleyGuide,day=careCalendarDay()){
 if(!choices.length)return null;
 const critical=choices.find(c=>c.mode==='wake'||c.mode==='water'||c.mode==='rest');
 if(critical)return critical;
 const recent=new Set(ledger.recent.filter(r=>r.day===day).map(r=>r.key));
 const options=choices.filter(c=>!recent.has(c.key));
 const current=ledger.choice?.day===day&&options.find(c=>c.key===ledger.choice.key);
 if(current)return current;
 return options.sort((a,b)=>a.rank-b.rank||a.key.localeCompare(b.key))[0]??null;
}
function finishValleyChoice(key,result='done'){
 if(!key||valleyGuide.choice?.key!==key)return;
 const day=careCalendarDay();
 valleyGuide.recent=[...valleyGuide.recent,{key,day,result}].slice(-VALLEY_ACTIVITY_LIMIT);
 valleyGuide.choice=null;valleyRenderedPlan=null;saveProgress();
 if(result==='done')toast('✨ Plan del valle completado.');
}
function checkValleyChoiceProgress(){
 const key=valleyGuide.choice?.key;
 if(typeof key!=='string')return;
 if(key.startsWith('place-')&&careMemory.albumPlaces?.[key.slice(6)])finishValleyChoice(key);
 else if(key.startsWith('try-')){
  const g=DINO_MAP_GUIDE.find(g=>'try-'+g.key===key);
  if(g&&careMemory[g.memory])finishValleyChoice(key);
 }
}
function nearestValleyWater(x){
 const all=[{key:'lake-water',x:650,title:'el lago'},{key:'plaza-water',x:SHARED_PLAZA_MID,title:'la fuente de la plaza'},
  {key:'river-water',x:x<4120?3955:4280,title:'el riachuelo'}];
 return all.sort((a,b)=>Math.abs(a.x-x)-Math.abs(b.x-x))[0];
}
function routeToValleyWater(){
 if(!player?.active||!sceneRef||plotReturn||isSleeping)return;
 if(homeInside||onSharedPlaza(player.x)||lakeDrinkHere(player.x)||riverDrinkHere(player.x)){performAction('drink');return;}
 const destination=nearestValleyWater(player.x);
 stopToChangeRoom();notePetInteraction();
 sceneRef.dinoPlanMotion={kind:'water-valley',until:Date.now()+Math.max(95000,12000+Math.abs(player.x-destination.x)/.14)};setMapRoute(destination.x);
 toast('💧 Rumbo a '+destination.title+'. Puedes parar con las flechas.');
}
function openWaterChoice(){
 if(plotReturn)return;
 openDinoPlanPanel();
 const line=$('#valleyPlanReason'),go=$('#valleyPlanGo'),skip=$('#valleyPlanSkip');
 if(!line||!go||!skip)return;
 valleyRenderedPlan={mode:'water'};
 line.textContent='Puedes ir a '+nearestValleyWater(player.x).title+' para beber.';
 go.textContent='Ir a beber';go.hidden=false;skip.hidden=true;
}
function lakeDrinkHere(x){return x>530&&x<1170;}
function riverDrinkHere(x){return x>3930&&x<4300;}
function renderValleyPlan(){
 const line=$('#valleyPlanReason'),go=$('#valleyPlanGo'),skip=$('#valleyPlanSkip');
 if(!line||!go||!skip)return;
 checkValleyChoiceProgress();
 const plan=plotReturn||guestShelter?null:pickValleyChoice(currentValleyChoices());
 valleyRenderedPlan=plan;
 line.textContent=plan?plan.line:guestShelter||plotReturn?'Vuelve a tu Tierra para ver tus planes del valle.':
  !player?.active?'Preparando un plan…':'No hay otro plan para hoy. Puedes seguir explorando a tu ritmo.';
 go.hidden=!plan;skip.hidden=!plan||plan.key.startsWith('care-');
 if(plan)go.textContent=plan.label;
}
function valleyTogetherPeers(now=performance.now()){
 if(!player?.active||!hasPublicWorld||liveRoom!==WORLD_LIVE_REQUEST||!liveRosterReady()||
    liveReplaced||navigator.onLine===false||hiddenAt||plotReturn||liveMeetVisit||worldMeetInvite||guestShelter)return [];
 return Object.entries(livePeers).filter(([uid,p])=>uid!==String(liveSelf)&&
  publicPeerOnTrail(p,liveMapSeen.get(uid),now)&&onSharedPlaza(p.x/100*WORLD_W)).map(([,p])=>p);
}
function inValleyTogetherPlaza(){return !homeInside&&!neighborhood&&!!player?.active&&onSharedPlaza(player.x);}
function renderValleyTogether(){
 const card=$('#valleyTogether');if(!card||$('#dinoPlanPanel')?.hidden!==false)return;
 const peers=valleyTogetherPeers(),count=peers.length;
 if(card.hidden!==!count)card.hidden=!count;
 if(!count)return;
 const here=inValleyTogetherPlaza(),status=$('#valleyTogetherStatus'),go=$('#valleyTogetherGo'),games=$('#valleyTogetherGames');
 const text=(count===1?'Hay otra mascota':'Hay '+count+' mascotas')+' en la plaza.'+(here?' Podéis jugar una partida juntos.':' ¿Vamos a saludar?');
 if(status.textContent!==text)status.textContent=text;
 go.hidden=here;go.disabled=!!publicPlazaTrip||!!publicPlazaRetry;
 games.hidden=!here;
 if(!here)return;
 const picker=$('#valleyTogetherPet');
 const signature=JSON.stringify(peers.map(p=>[p.uid,socialPetLabel(p)]));
 if(picker.dataset.signature!==signature){
  const selected=picker.value;
  picker.replaceChildren(...peers.map(p=>new Option(socialPetLabel(p),String(p.uid))));
  if(peers.some(p=>String(p.uid)===selected))picker.value=selected;
  else picker.value=String(peers.slice().sort((a,b)=>Math.abs(a.x/100*WORLD_W-player.x)-Math.abs(b.x/100*WORLD_W-player.x))[0].uid);
  picker.dataset.signature=signature;
 }
 const peer=peers.find(p=>String(p.uid)===picker.value);
 const close=nearValleyTogetherPeer(peer);
 $('#valleyTogetherNear').hidden=!peer||close;
 $('#valleyTogetherModes').hidden=!close;
}
function nearValleyTogetherPeer(peer){return !!peer&&inValleyTogetherPlaza()&&Math.abs(peer.x/100*WORLD_W-player.x)<=440;}
function approachValleyTogetherPeer(){
 if(!inValleyTogetherPlaza())return;
 const peer=valleyTogetherPeers().find(p=>String(p.uid)===$('#valleyTogetherPet')?.value);
 if(!peer){renderValleyTogether();return;}
 if(nearValleyTogetherPeer(peer)){renderValleyTogether();return;}
 const x=peer.x/100*WORLD_W;
 rememberLiveMeetOrigin();liveMeetOrigin.pending=false;dinoMeetFocus={uid:String(peer.uid),name:peer.name};
 closeDinoPlanPanel();travelToDinoSpot({key:'meet',x,reach:54},'el punto de encuentro con '+peer.name);
 syncLiveMeetGuide();
}
function goToValleyTogether(){
 if(!valleyTogetherPeers().length){renderValleyTogether();toast('La plaza acaba de quedarse vacía.');return;}
 if(isSleeping){toast('🌙 Despierta a Dino antes de salir.');return;}
 closeDinoPlanPanel();
 void requestPublicWorldEntry();
}
function chooseValleyTogetherGame(mode){
 if(!['jumps','ttt','rps'].includes(mode)||!inValleyTogetherPlaza())return;
 const uid=$('#valleyTogetherPet')?.value;
 const peer=valleyTogetherPeers().find(p=>String(p.uid)===uid);
 if(!nearValleyTogetherPeer(peer)){
  renderValleyTogether();toast(peer?'Acércate un poco más para jugar.':'Esa mascota ya no está en la plaza.');return;
 }
 if(inviteRosterPet(uid,mode))closeDinoPlanPanel();
}
function applyValleyPlan(){
 const p=valleyRenderedPlan;
 if(!p||!player?.active||!sceneRef)return;
 const neighbor=p.mode==='neighbor'?npcs.find(n=>n.name===p.id):null;
 if(!p.key?.startsWith('care-')&&p.mode!=='water'&&(!currentValleyChoices().some(candidate=>candidate.key===p.key)||
    p.mode==='neighbor'&&!neighborRematchReady(neighbor,player.x,sceneRef.time.now))){
  renderValleyPlan();toast('Ese plan ya no está disponible. Te muestro qué puedes hacer ahora.');return;
 }
 closeDinoPlanPanel();
 if(p.mode==='wake'){wakeUp(true);return;}
 if(p.mode==='water'){routeToValleyWater();return;}
 if(p.mode==='rest'){if(homeInside)performAction('sleep');else visitHomeDoor();return;}
 valleyGuide.choice={key:p.key,day:careCalendarDay()};saveProgress();
 if(p.mode==='neighbor'){startNeighborGame(p.game,neighbor);return;}
 if(p.mode==='place'){goToDinoDestination(p.id);return;}
 const g=DINO_MAP_GUIDE.find(g=>g.key===p.id);if(!g)return;
 const s=mapGuideState(g,sceneRef);
 if(s.key==='play')g.start(sceneRef);else travelToDinoSpot(g,g.area);
}

function careRitual(memory,preferences=['pet','play','wash']){
 const counts=preferences.map(key=>[key,memory.days.reduce((n,[,mask])=>n+Number(Boolean(mask&CARE_MEMORY_BITS[key])),0)]);
 counts.sort((a,b)=>b[1]-a[1]);
 return counts[0]?.[1]>=2&&counts[0][1]>(counts[1]?.[1]??0)?counts[0][0]:null;
}
function careMemoryGreeting(raw,today,now=Date.now()){
 const memory=readCareMemory(raw,today,now);
 if(memory.greeted===today)return null;
 const latest=memory.days.filter(([day])=>day<today).at(-1);
 if(!latest)return null;
 const [day,mask]=latest,ritual=careRitual(memory);
 const action=ritual&&mask&CARE_MEMORY_BITS[ritual]?ritual:Object.keys(CARE_MEMORY_BITS).find(key=>mask&CARE_MEMORY_BITS[key]);
 return {memory:{...memory,greeted:today},words:'¡Qué bien verte! Me acuerdo: '+(day===today-1?'ayer ':'el otro día ')+CARE_MEMORY_WORDS[action]+'.'};
}
function reunionPlan(raw,{now=Date.now(),away=0,meters={},sick=false,thermal='comfortable'}={}){
 if(!Number.isFinite(away)||away<REUNION_MIN_AWAY)return null;
 const mem=readCareMemory(raw,careCalendarDay(now),now);
 if(mem.lastReunionAt&&now-mem.lastReunionAt<REUNION_COOLDOWN)return null;
 const quiet=sick||thermal==='cold'||thermal==='hot'||meters.hunger<28||meters.thirst<28||meters.energy<25||meters.happiness<27;
 const safeMoment=mem.moment&&REUNION_MOMENTS[mem.moment.kind];
 const old=careMemoryGreeting(mem,careCalendarDay(now),now);
 const result=quiet?{pose:null,line:'Qué bien que hayas vuelto. Me quedo aquí contigo.'}:safeMoment?
  {...safeMoment,line:'¡Qué bien verte! '+safeMoment.line}:old?{pose:'dino-hello',line:old.words}:{pose:'dino-hello',line:'¡Qué bien que hayas vuelto!'};
 return {...result,memory:{...(old?.memory??mem),lastReunionAt:now}};
}
let careMemory={days:[],greeted:null,moment:null,lastReunionAt:0};
function rememberPetCare(kind,now=Date.now(),neighbor=null){
 const canonical=['ball','butterfly'].includes(kind)?'play':kind==='rain'?'pet':kind;
 if(now-petLife.lastCare>=9500){petLife.bond=Math.min(100,petLife.bond+(canonical==='pet'?3:2));petLife.lastCare=now;if(['pet','play','wash'].includes(canonical))petLife.favorite=canonical;}
 if(Object.hasOwn(REUNION_MOMENTS,kind)){
  careMemory=careMemoryWithAction(careMemory,canonical,careCalendarDay(now));
  careMemory=rememberDinoHabit(careMemory,kind,careCalendarDay(now));
  careMemory=neighbor?writeNeighborAlbumMoment(careMemory,kind,neighbor,careCalendarDay(now)):
   writeDinoAlbumMoment(careMemory,kind,careCalendarDay(now));
  careMemory.moment={kind,at:now};
  const habit=careMemory.habitChoice;
  const ritual=habit?(habit==='pet'?'pet':'play'):careRitual(careMemory);if(ritual)petLife.favorite=ritual;
  renderDinoBond();renderDinoAlbum();
 }
}
function stopDinoReunion(scene=sceneRef){
 if(!scene)return;
 scene.reunionPending=null;
 const r=scene.reunionActive;
 if(r){r.ball?.destroy();scene.reunionActive=null;scene.greetingUntil=0;}
}
function queueDinoReunion(scene,away){
 if(!scene||away<REUNION_MIN_AWAY)return;
 stopDinoReunion(scene);
 scene.reunionPending={away,start:null};
}
function offerCareMemoryGreeting(scene,time,available){
 const active=scene.reunionActive;
 if(active&&(!available||time>=active.until)){active.ball?.destroy();scene.reunionActive=null;}
 else if(active?.ball){const scale=Math.min(1.2,player.scaleX);active.ball.setPosition(player.x+46*scale,homeInside?GROUND_Y-49:player.body.bottom-12);}
 const pending=scene.reunionPending;
 if(!pending)return;
 if(pending.start===null)pending.start=time;
 if(time-pending.start>10000){scene.reunionPending=null;return;}
 if(time-pending.start<1000||!available||!$('#bubble')?.hidden)return;
 if(['#socialHub','#needsPanel','#dinoMissionsPanel','#festivalPanel','#homeDecorPanel','#plotGuestPanel','#plazaChatOverlay','#privateChatOverlay'].some(id=>$(id)?.hidden===false))return;
 scene.reunionPending=null;
 const plan=reunionPlan(careMemory,{away:pending.away,meters,sick:petLife.sick,thermal:lastThermalStatus});
 if(!plan)return;
 careMemory=plan.memory;
 if(plan.pose){
  const ball=plan.prop?createVisibleBall(player.x+46*player.scaleX,homeInside?GROUND_Y-49:player.body.bottom-12).setDisplaySize(24,24).setDepth(DINO_FRONT_DEPTH+.21).setName('reunion-ball'):null;
  scene.reunionActive={pose:plan.pose,ball,until:time+2450};
 }
 toast('💚 '+petName+': «'+plan.line+'»');
 saveProgress();
}
const DINO_PLAN_LABELS={
 shelter:{icon:'🏡',button:'Vamos al refugio',line:'¿Me acompañas al refugio? Aquí fuera no estoy a gusto.'},
 ball:{icon:'⚽',button:'Jugar a la pelota',line:'¿Jugamos a la pelota otra vez?'},
 play:{icon:'🎾',button:'Jugar juntos',line:'¿Jugamos un rato? Me apetece estar contigo.'},
 pet:{icon:'💚',button:'Hacerle mimos',line:'¿Me haces unos mimos? Me gusta quedarme cerca de ti.'},
 butterfly:{icon:'🦋',button:'Ir a verlas',line:'Hay mariposas cerca. ¿Vamos a verlas?'},
 rain:{icon:'🌧️',button:'Mirar la lluvia',line:'Está lloviendo. ¿Nos sentamos junto a la ventana con mi manta?'},
 bedtime:{icon:'🌙',button:'Acompañarle a la cama',line:'Me pesan los ojos… ¿Me acompañas a dormir?'},
 rematch:{icon:'🤝',button:'Jugar otra vez',line:'¿Otra ronda?'},
 fireflies:{icon:'✨',button:'Mirar las luciérnagas',line:'¿Ves esas lucecitas entre los árboles? ¿Nos quedamos un momento?'},
 stones:{icon:'💧',button:'Lanzar una piedrita',line:'Mira qué lisa es esta piedra. ¿La hacemos rebotar en el lago?'},
 crystals:{icon:'💎',button:'Jugar con los cristales',line:'¡Los cristales se encienden por turnos! ¿Puedes repetir el orden?'},
 hillrace:{icon:'🏁',button:'Correr con Luna',line:'¿Una carrera hasta la bandera? Sin prisas hasta que diga «¡Ya!».'},
 fossils:{icon:'🐚',button:'Buscar fósiles',line:'Hay dibujos raros en estas piedras. ¿Les quitamos el polvo?'},
 pterosaur:{icon:'🪽',button:'Seguir al pterosaurio',line:'Mira hacia dónde vuela. ¿Lo seguimos?'},
 mudtracks:{icon:'🐾',button:'Seguir las huellas',line:'¡Huellas en el barro! ¿A dónde llevarán?'}
};
const DINO_BEDTIME_COOLDOWN=18*3600000;
const DINO_PLAN_COOLDOWN=12*60000,DINO_PLAN_PAUSE=90*1000,DINO_PLAN_LIFE=65000;
let dinoPlanHistory={at:0,types:{}},dinoOffer=null;
function readDinoPlanHistory(raw,now=Date.now()){
 const read=(v,max=DINO_PLAN_COOLDOWN)=>Number.isSafeInteger(v)&&v>0&&v<=now&&v>=now-max?v:0;
 const types={};for(const kind of Object.keys(DINO_PLAN_LABELS)){const at=read(raw?.types?.[kind],kind==='bedtime'?DINO_BEDTIME_COOLDOWN:DINO_PLAN_COOLDOWN);if(at)types[kind]=at;}
 return {at:read(raw?.at),types};
}
function dinoShelterWeather(w,thermal,wet){
 const code=Number(w?.weather_code),wind=Number(w?.wind_gust_10m??w?.wind_speed_10m??0);
 return thermal==='cold'||[65,67,75,82,86,95,96,99].includes(code)||wind>=55||((w?.precipitation??0)>0&&wet>=.34);
}
function dinoRainNow(weather){
 return !!weather&&((Number(weather.precipitation)||0)>0||[51,53,55,56,57,61,63,65,66,67,80,81,82].includes(Number(weather.weather_code)))&&
  ![71,73,75,77,85,86].includes(Number(weather.weather_code));
}
function rainHasWindow(type){return ['house','cabin','castle','chalet','garage','palace','villa'].includes(type);}
function rainPlanLabel(type){
 return rainHasWindow(type)?DINO_PLAN_LABELS.rain:{icon:'🌧️',button:'Arroparnos',line:'Llueve fuera. ¿Nos arropamos un rato?'};
}
function dinoPlanLabel(kind,offer){
 if(kind==='rain')return rainPlanLabel(shelterAppearance.type);
 if(kind==='rematch')return offer?.mode==='ball'
  ?{icon:'⚽',button:'Jugar a la pelota',line:'Me gustó pasarte la pelota. ¿Otra ronda?'}
  :{icon:'🎾',button:'Jugar a los saltos',line:'Me gustó copiar tus saltos. ¿Jugamos otra vez?'};
 return DINO_PLAN_LABELS[kind];
}
function dinoPlanDryGround(x){
 return Number.isFinite(x)&&x>=110&&x<=13800&&!(x>=530&&x<=1170)&&!(x>=3840&&x<=4410);
}
function neighborRematchReady(n,x,time){
 return !!n?.obj?.active&&!n.joinedGame&&/^[bp][1-9]$/.test(n.sharedGame??'')&&
  n.energy>=.43&&n.hunger<.65&&n.thirst<.65&&(n.fun??.55)>=.38&&
  !['rest','shelter','drink','graze'].includes(n.intent)&&time>=(n.noPrankUntil??0)&&
  dinoPlanDryGround(x)&&dinoPlanDryGround(n.obj.x)&&Math.abs(n.obj.x-x)<=130;
}
function findNeighborRematch(neighbors,x,time){
 let chosen=null;
 for(const n of neighbors){
  if(neighborRematchReady(n,x,time)&&(!chosen||Math.abs(n.obj.x-x)<Math.abs(chosen.obj.x-x)))chosen=n;
 }
 return chosen?{name:chosen.name,mode:valleyNeighborFavorite(chosen)??'play'}:null;
}
function rematchNeedsAllow(m){
 return m.energy>=43&&m.thirst>=42&&m.hunger>=40;
}
function activeRematchNeighbor(offer,scene){
 if(!scene||!player?.active||homeInside||plotReturn||isSleeping||petLife.sick||dinoRainNow(localWeather)||
    worldSceneLight?.isDay===false||scene.scooter||scene.mapRoute!=null||scene.neighborGame||scene.pendingNeighborGame||
    scene.bedWalk||dinoShelterWeather(localWeather,lastThermalStatus,petThermal.wet)||!rematchNeedsAllow(meters))return null;
 const n=npcs.find(n=>n.name===offer.name);
 return neighborRematchReady(n,player.x,scene.time.now)&&offer.mode===valleyNeighborFavorite(n)?n:null;
}
function canOfferDinoBedtime({inside,plot,dark,sick,meters={}}){
 return inside&&!plot&&dark===true&&!sick&&meters.hunger>=28&&meters.thirst>=30&&
   Number.isFinite(meters.energy)&&meters.energy>=12&&meters.energy<=48;
}
function chooseDinoPlan({now=Date.now(),x,inside=false,plot=false,ready=true,danger=false,weatherReady=false,sick=false,meters={},bored=false,idle=0,favorite=null,butterfly=null,dark=false,rain=false,rematch=null,fireflies=false,stones=false,crystals=false,hillrace=false,history=null}={}){
 if(!ready||plot||!Number.isFinite(x))return null;
 const h=readDinoPlanHistory(history,now);
 if(h.at&&now-h.at<DINO_PLAN_PAUSE)return null;
 const allowed=kind=>!h.types[kind]||now-h.types[kind]>=DINO_PLAN_COOLDOWN;
 if(!inside&&danger&&weatherReady&&dinoPlanDryGround(x)&&x<3840&&allowed('shelter'))return {kind:'shelter',target:1600};
 if(canOfferDinoBedtime({inside,plot,dark,sick,meters})){
  return idle>=14000&&!h.types.bedtime?{kind:'bedtime'}:null;
 }
 if(sick||danger||meters.thirst<30||meters.hunger<28||meters.energy<27)return null;
 if(inside&&rain&&idle>=(favorite==='rain'?8500:19000)&&allowed('rain'))return {kind:'rain'};
 if(!inside&&!dark&&!rain&&idle>=6500&&rematch&&rematchNeedsAllow(meters)&&allowed('rematch')){
  return {kind:'rematch',name:rematch.name,mode:rematch.mode};
 }
 if(!inside&&dark&&!rain&&fireflies&&idle>=8000&&allowed('fireflies'))return {kind:'fireflies'};
 if(!inside&&!dark&&!rain&&stones&&idle>=7800&&allowed('stones'))return {kind:'stones'};
 if(!inside&&crystals&&idle>=6200&&allowed('crystals'))return {kind:'crystals'};
 if(!inside&&!dark&&!rain&&hillrace&&idle>=6200&&allowed('hillrace'))return {kind:'hillrace'};
 const seeButterfly=!inside&&!dark&&dinoPlanDryGround(x)&&dinoPlanDryGround(butterfly)&&Math.abs(butterfly-x)>=115&&Math.abs(butterfly-x)<=400&&
  !(Math.min(x,butterfly)<3840&&Math.max(x,butterfly)>4410)&&!(Math.min(x,butterfly)<530&&Math.max(x,butterfly)>1170)&&allowed('butterfly');
 if(bored&&allowed('play')&&allowed('ball')&&allowed('pet')){
  if(favorite==='butterfly'&&seeButterfly)return {kind:'butterfly',target:butterfly};
  return {kind:favorite==='ball'?'ball':favorite==='pet'?'pet':'play'};
 }
 if(idle>=45000&&seeButterfly)return {kind:'butterfly',target:butterfly};
 return null;
}
const FIRST_WALK_MOVED=1,FIRST_WALK_PET=2,FIRST_WALK_HOME=4,FIRST_WALK_ALL=7;
let firstWalk={steps:0,hidden:false};
function readFirstWalk(raw){
 if(!raw||!Number.isInteger(raw.steps)||raw.steps<0||raw.steps>FIRST_WALK_ALL)return null;
 return {steps:raw.steps,hidden:raw.hidden===true,dismissed:raw.steps===FIRST_WALK_ALL&&raw.dismissed===true};
}
function renderFirstWalk(){
 const panel=$('#dinoFirstWalk'),body=$('#firstWalkBody'),button=$('#firstWalkToggle'),shortcut=$('#openDinoPlan');
 if(!panel||!body||!button)return;
 const steps=firstWalk?.steps??0,done=steps===FIRST_WALK_ALL;
 const dismissed=done&&firstWalk.dismissed===true,enabled=!!firstWalk&&(done||!firstWalk.hidden);
 panel.hidden=dismissed;
 shortcut?.classList.toggle('has-first-walk',enabled&&!done);
 const title=$('#firstWalkTitle');title.textContent='🐾 Primer paseo con '+petName;
 body.hidden=!enabled||dismissed;button.hidden=done;
 const dismiss=$('#firstWalkDismiss');if(dismiss)dismiss.hidden=!done||dismissed;
 button.textContent=enabled?'Ocultar guía':firstWalk?'Mostrar guía':'Ver guía';
 button.setAttribute('aria-expanded',String(enabled));
 const completed=[FIRST_WALK_MOVED,FIRST_WALK_PET,FIRST_WALK_HOME].filter(step=>steps&step).length;
 $('#firstWalkProgress').textContent=done?'¡Primer paseo completado!':completed+' de 3 pasos';
 for(const item of panel.querySelectorAll('[data-first-step]')){
  const checked=!!(steps&Number(item.dataset.firstStep));
  item.dataset.done=String(checked);
  item.querySelector('.first-walk-check').textContent=checked?'✓':'○';
  item.querySelector('.first-walk-state').textContent=checked?'Completado':'Pendiente';
 }
}
function noteFirstWalk(step){
 if(!firstWalk||firstWalk.steps&step)return;
 firstWalk.steps|=step;syncDinoOffer();saveProgress();
}
function updateFirstWalkMotion(scene,canTravel,left,right){
 if(!firstWalk||firstWalk.steps&FIRST_WALK_MOVED)return;
 if(!canTravel||left===right||homeInside||plotReturn||neighborhood||!player?.active){scene.firstWalkMotion=null;return;}
 const direction=left?-1:1;
 if(scene.firstWalkMotion?.direction!==direction){scene.firstWalkMotion={direction,x:player.x};return;}
 if((player.x-scene.firstWalkMotion.x)*direction>=24)noteFirstWalk(FIRST_WALK_MOVED);
}
function syncDinoOffer(){
 const btn=$('#openDinoPlan'),panel=$('#dinoPlanPanel');
 if(!btn||!panel)return;
 const tone=dinoOffer?dinoPlanLabel(dinoOffer.kind,dinoOffer):null;
 const speaker=dinoOffer?.kind==='rematch'?dinoOffer.name:dinoOffer?.kind==='hillrace'?'Luna':null;
 btn.classList.toggle('has-idea',!!tone);
 const icon=$('#dinoPlanShortcutIcon'),symbol=tone?.icon||'🧭';if(icon&&icon.textContent!==symbol)icon.textContent=symbol;
 const starter=firstWalk&&!firstWalk.hidden&&firstWalk.steps!==FIRST_WALK_ALL;
 btn.setAttribute('aria-label',speaker?speaker+' te invita a jugar':tone?'Dino tiene un plan':starter?'Plan · Primer paseo':'Planes de Dino y del vecindario');
 renderFirstWalk();syncPlanCount();
 const title=$('#dinoPlanTitle');if(title)title.textContent=speaker?'🤝 Invitación de '+speaker:'🐾 Un plan de Dino';
 $('#dinoPlanText').textContent=tone?(speaker?speaker+': ':'')+'«'+tone.line+'»':'Aquí aparecen los planes de Dino y las invitaciones de los vecinos.';
 const accept=$('#acceptDinoPlan'),skip=$('#skipDinoPlan');accept.hidden=!tone;skip.hidden=!tone;if(tone)accept.textContent=tone.button;
}
function closeDinoPlanPanel(){
 const panel=$('#dinoPlanPanel'),btn=$('#openDinoPlan');
 if(!panel||panel.hidden)return;
 const restore=panel.contains(document.activeElement);
 panel.hidden=true;btn?.setAttribute('aria-expanded','false');
 if(restore)btn?.focus({preventScroll:true});
 syncTelegramBackButton();
}
function clearDinoOffer(){if(dinoOffer){dinoOffer=null;syncDinoOffer();}}
function openDinoPlanPanel(){
 const panel=$('#dinoPlanPanel');if(!panel)return;
 const opening=panel.hidden;
 closeNeedsPanel();closeFestivalPanel();closeDinoDestinations(false);
 if(mobileActionsOpen())toggleMobileActions(false);
 touchDirection=0;resetEdgeSteering();
 if(!dinoOffer){
  const nearby=canPlayCaveMemory(sceneRef)?'crystals':hillRaceNeighbor(sceneRef)?'hillrace':canSearchFossils(sceneRef)?'fossils':null;
  if(nearby)dinoOffer={kind:nearby,expires:Date.now()+DINO_PLAN_LIFE};
 }
 syncDinoOffer();
 panel.hidden=false;$('#openDinoPlan')?.setAttribute('aria-expanded','true');
 renderValleyPlan();renderMoreDinoPlans();renderValleyTogether();
 if(opening){const body=panel.querySelector('.dino-plan-scroll');if(body)body.scrollTop=0;$('#closeDinoPlan')?.focus({preventScroll:true});}
 syncTelegramBackButton();
}
function skipDinoPlan(){clearDinoOffer();closeDinoPlanPanel();}
function startDinoPlan(){
 const offer=dinoOffer,scene=sceneRef;
 if(!offer||Date.now()>offer.expires||!scene||!player?.active){skipDinoPlan();return;}
 clearDinoOffer();closeDinoPlanPanel();
 if(isSleeping||scene.bedWalk||plotReturn||scene.mapRoute!=null||scene.neighborGame){toast('🐾 Podemos hacerlo después.');return;}
 if(offer.kind==='rematch'){
  const n=activeRematchNeighbor(offer,scene);
  if(!n){toast('🐾 La invitación ya no está disponible.');return;}
  stopDinoReunion(scene);resetEdgeSteering();autoWalkDirection=0;
  startNeighborGame(offer.mode,n);return;
 }
 if(offer.kind==='fireflies'){startFireflyWatch(scene);return;}
 if(offer.kind==='stones'){startLakeStone(scene);return;}
 if(offer.kind==='crystals'){openCaveMemory(scene);return;}
 if(offer.kind==='fossils'){openFossils(scene);return;}
 if(offer.kind==='hillrace'){startHillRace(scene);return;}
 if(offer.kind==='rain'){startRainTogether(scene);return;}
 if(offer.kind==='bedtime'){
  if(canOfferDinoBedtime({inside:homeInside,plot:plotReturn,dark:worldSceneLight?.isDay===false,sick:petLife.sick,meters}))beginDinoSleep(scene,true);
  else toast('🌙 Podemos dejarlo para otra noche.');
  return;
 }
 if(['play','ball','pet'].includes(offer.kind)){
  if(petLife.sick||meters.energy<25||meters.thirst<26||meters.hunger<23){toast('💚 Primero necesito un poco de cuidado.');return;}
  if(offer.kind==='ball')socialTrick('ball');else performAction(offer.kind);
  return;
 }
 if(homeInside||scene.scooter||!dinoPlanDryGround(player.x)||offer.kind==='shelter'&&player.x>=3840||
    offer.kind==='butterfly'&&(Math.abs(player.x-offer.target)>530||
    (Math.min(player.x,offer.target)<3840&&Math.max(player.x,offer.target)>4410)||
    (Math.min(player.x,offer.target)<530&&Math.max(player.x,offer.target)>1170))){
  toast('🐾 Ese plan queda lejos ahora.');return;
 }
 stopDinoReunion();touchDirection=0;resetEdgeSteering();autoWalkDirection=0;specialAnim='';
 scene.dinoPlanMotion={kind:offer.kind,until:Date.now()+42000};
 setMapRoute(offer.target);
 toast(offer.kind==='shelter'?'🏡 Vamos por el camino al refugio.':'🦋 Vamos despacito a verlas.');
}
function finishDinoPlan(kind){
 if(kind==='water-valley'){performAction('drink');return;}
 if(kind==='sofa'){sitOnRoomSofa();return;}
 if(kind==='bowl'||kind==='fountain'){beginDinoBowlSip(sceneRef,kind);return;}
 if(kind==='rain'){settleRainTogether(sceneRef);return;}
 if(kind==='shelter'&&nearHomeDoor(player?.x)&&!homeInside){enterHome();if(homeInside){careMemory=writeDinoAlbumMoment(careMemory,'shelter',careCalendarDay());saveProgress();}return;}
 if(kind==='butterfly'){
  if((sceneRef?.butterflies??[]).some(b=>b.active&&Math.abs(b.baseX-player.x)<100)){rememberPetCare('butterfly');showPetThought('🦋');toast('🦋 Aquí están. Podemos quedarnos a verlas.');saveProgress();}
  else toast('🦋 Parece que ya se han ido volando.');
 }
}
function updateDinoInitiative(scene,time,ready){
 if(time<(scene.nextDinoOfferCheck??0))return;scene.nextDinoOfferCheck=time+550;
 const now=Date.now();
 if(dinoOffer){
  if(now>=dinoOffer.expires||plotReturn||isSleeping||dinoOffer.kind==='shelter'&&homeInside||dinoOffer.kind==='butterfly'&&homeInside||dinoOffer.kind==='rain'&&(!homeInside||!dinoRainNow(localWeather))||
    dinoOffer.kind==='rematch'&&!activeRematchNeighbor(dinoOffer,scene)||
    dinoOffer.kind==='fireflies'&&!canWatchFireflies(scene)||
    dinoOffer.kind==='stones'&&!canSkipLakeStone(scene)||
    dinoOffer.kind==='crystals'&&!canPlayCaveMemory(scene)||
    dinoOffer.kind==='fossils'&&!canSearchFossils(scene)||
    dinoOffer.kind==='hillrace'&&!hillRaceNeighbor(scene)||
    dinoOffer.kind==='bedtime'&&!canOfferDinoBedtime({inside:homeInside,plot:plotReturn,dark:worldSceneLight?.isDay===false,sick:petLife.sick,meters}))clearDinoOffer();
  return;
 }
 if(!ready||hiddenAt||scene.mapRoute!=null||scene.neighborGame||scene.rainMoment||scene.fireflyWatch||scene.lakeStone||scene.hillRace||player?.active!==true||scene.reunionPending||scene.reunionActive||
    ['#socialHub','#shelterHub','#plazaChatOverlay','#privateChatOverlay','#plotGuestPanel','#needsPanel','#dinoMissionsPanel','#festivalPanel','#dinoPlanPanel','#dinoDestinations','#caveMemoryPanel','#fossilPanel','#fossilPartners'].some(id=>$(id)?.hidden===false)||
    $('#bubble')?.hidden===false||$('#dinoNeedAlert')?.hidden===false)return;
 const danger=!homeInside&&dinoShelterWeather(localWeather,lastThermalStatus,petThermal.wet);
 if(danger){if(scene.shelterSignalSince==null)scene.shelterSignalSince=time;}else scene.shelterSignalSince=null;
 const x=player.x,idle=Math.max(0,performance.now()-(petLastInteractionAt??performance.now()));
 let butterfly=null,near=Infinity;
 for(const b of scene.butterflies??[]){const distance=Math.abs(x-b.baseX);
  if(b.active&&dinoPlanDryGround(b.baseX)&&distance>=115&&distance<=400&&distance<near){butterfly=b.baseX;near=distance;}
 }
 const rematch=!homeInside&&!plotReturn&&!danger&&!scene.pendingNeighborGame&&idle>=6500?findNeighborRematch(npcs,x,time):null;
 const plan=chooseDinoPlan({now,x,inside:homeInside,plot:!!plotReturn,danger,weatherReady:scene.shelterSignalSince!=null&&time-scene.shelterSignalSince>=3500,
  sick:petLife.sick,meters,bored:petBored,idle,favorite:favoriteDinoHabit(now)??(careMemory.moment?.kind==='ball'?'ball':null),butterfly,dark:worldSceneLight?.isDay===false,rain:dinoRainNow(localWeather),rematch,fireflies:canWatchFireflies(scene),stones:canSkipLakeStone(scene),crystals:canPlayCaveMemory(scene),hillrace:!!hillRaceNeighbor(scene),history:dinoPlanHistory});
 if(!plan)return;
 dinoOffer={...plan,expires:now+(plan.kind==='rematch'?25000:DINO_PLAN_LIFE)};
 dinoPlanHistory=readDinoPlanHistory(dinoPlanHistory,now);dinoPlanHistory.at=now;dinoPlanHistory.types[plan.kind]=now;
 syncDinoOffer();const label=dinoPlanLabel(plan.kind,plan),speaker=plan.kind==='rematch'?plan.name:plan.kind==='hillrace'?'Luna':petName;
 toast(label.icon+' '+speaker+': «'+label.line+'»');
 saveProgress();
}
const RAIN_TOGETHER_DURATION=9200,RAIN_MEMORY_AFTER=2700;
function rainTogetherPhase(elapsed){return elapsed>=RAIN_TOGETHER_DURATION?'done':elapsed>=RAIN_MEMORY_AFTER?'memory':'settling';}
function startRainTogether(scene){
 if(!scene||!player?.active||!homeInside||!dinoRainNow(localWeather)||petLife.sick||isSleeping||meters.thirst<25||meters.hunger<24){
  toast('🌧️ Ahora no podemos hacer ese plan.');return;
 }
 stopRainTogether(scene);stopDinoReunion(scene);touchDirection=0;resetEdgeSteering();autoWalkDirection=0;specialAnim='';scene.petComfortAt=null;
 const x=rainHasWindow(shelterAppearance.type)?1800:1690;
 if(Math.abs(player.x-x)<=30){settleRainTogether(scene);return;}
 scene.dinoPlanMotion={kind:'rain',until:Date.now()+10000};setMapRoute(x);
 toast('🌧️ '+petName+' busca un rincón para acurrucarse.');
}
function quiltTexture(scene){
 const key='dm-rain-quilt';
 if(scene.textures.exists(key))return key;
 const t=scene.textures.createCanvas(key,142,56),c=t.getContext(),{oval,poly,line,fade}=shelterCanvasTools(c);
 oval(72,40,67,13,'#392c2452');
 poly([[11,28],[38,16],[115,18],[132,39],[112,49],[35,47],[10,39]],fade('#d29073','#794d53',51));
 poly([[15,29],[43,19],[109,20],[120,31],[104,40],[34,39],[18,35]],fade('#ebbd8f','#bb826f',38));
 for(let x=28;x<106;x+=15)line([[x,24],[x+9,38]],'#8f584f70',1.2);
 for(let y=24;y<41;y+=6)line([[25,y],[104,y+2]],'#ffe0b6a0',1.1);
 line([[18,39],[34,44],[112,44],[126,37]],'#f6c6a5a0',1.6);
 for(let x=36;x<112;x+=7)line([[x,44],[x-1,49]],'#ddb296',1);
 t.refresh();return key;
}
function settleRainTogether(scene){
 if(!scene||!player?.active||!homeInside||!dinoRainNow(localWeather)||petLife.sick||isSleeping)return;
 stopRainTogether(scene);player.setVelocity(0,0);player.setAccelerationX(0);scene.greetingUntil=0;scene.greetingPending=false;
 const size=Math.max(.82,Math.min(1.16,player.scaleX));
 const quilt=scene.add.image(player.x,player.y+9*size,quiltTexture(scene)).setName('dino-rain-quilt').setDepth(DINO_FRONT_DEPTH-.08).setScale(size).setAlpha(.2);
 scene.tweens.add({targets:quilt,alpha:1,duration:320,ease:'Sine.Out'});
 scene.rainMoment={since:scene.time.now,recorded:false,quilt};
 nextAutoBehavior=Math.max(nextAutoBehavior,scene.time.now+RAIN_TOGETHER_DURATION+3000);
 toast(rainHasWindow(shelterAppearance.type)?'🌧️ '+petName+' se acurruca junto a la ventana.':'🌧️ '+petName+' se acurruca a escuchar la lluvia.');
}
function stopRainTogether(scene=sceneRef){
 if(!scene)return;
 if(scene.dinoPlanMotion?.kind==='rain')setMapRoute(null);
 if(scene.rainMoment){scene.rainMoment.quilt?.destroy();scene.rainMoment=null;}
}
function updateRainTogether(scene,time,manual){
 const r=scene.rainMoment;
 if(!homeInside||isSleeping||petLife.sick||manual||!dinoRainNow(localWeather)){
  if(r||scene.dinoPlanMotion?.kind==='rain')stopRainTogether(scene);
  return false;
 }
 if(!r)return false;
 const phase=rainTogetherPhase(time-r.since);
 if(phase==='done'){stopRainTogether(scene);return false;}
 if(phase==='memory'&&!r.recorded){
  r.recorded=true;rememberPetCare('rain');saveProgress();
 }
 return true;
}
const DINO_FIREFLY_CLUSTERS=[6040,6460,6920,7380,7935];
const FIREFLY_MOMENT_MS=6500,FIREFLY_MEMORY_MS=2300;
function activitySkyBlock(kind,isDay,weather){
 if(kind==='herd')return lakeHerdWeatherBlock(weather);
 if(kind==='pterosaur')return pteroWeatherBlock(weather);
 if(kind==='mudtracks')return sceneRef?.mudTrail?.step!=null&&!dinoRainNow(weather)?'':mudTrailBlock(weather);
 if(!['stones','hillrace','fireflies'].includes(kind))return '';
 if(isDay!==true&&isDay!==false)return 'Hora del valle sin confirmar';
 if(kind==='fireflies'&&isDay)return 'Vuelve de noche';
 if(kind!=='fireflies'&&!isDay)return 'Vuelve de día';
 if(!weather)return 'Clima del valle sin confirmar';
 const code=Number(weather.weather_code),wind=Number(weather.wind_speed_10m)||0;
 if(dinoRainNow(weather))return 'Espera a que pare la lluvia';
 if(kind==='stones'&&wind>=23)return 'Espera a que baje el viento';
 if(kind==='fireflies'){
  if([45,48].includes(code))return 'Espera a que se disipe la niebla';
  if([71,73,75,77,85,86,95,96,99].includes(code))return 'Espera a que se calme el tiempo';
  if(wind>=22||(Number(weather.wind_gust_10m)||0)>=32)return 'Espera a que baje el viento';
 }
 return '';
}
function forestCanGlow({dark,weather,inside=false,plot=false}={}){
 return !inside&&!plot&&!activitySkyBlock('fireflies',dark===true?false:dark===false?true:null,weather);
}
function nearestForestLights(x){
 if(!Number.isFinite(x))return null;
 let best=null,reach=155;
 for(const center of DINO_FIREFLY_CLUSTERS){
  const gap=Math.abs(center-x);
  if(gap<reach){best=center;reach=gap;}
 }
 return best;
}
function nearForestLights(x){return nearestForestLights(x)!=null;}
function fireflyPoint(center,index,clock,reduce=false){
 const t=reduce?0:clock%340000;
 const phase=t*.00125+index*2.37,span=(index*47)%147-73;
 return {x:center+span+Math.sin(phase)*17,y:GROUND_Y-42-(index*23)%74+Math.cos(phase*.65+index)*10,
  light:reduce?.36:.20+.8*Math.max(0,Math.sin(t*.0016+index*1.41))**2};
}
function activeForestFireflies(){
 return forestCanGlow({dark:worldSceneLight?.isDay===false,weather:localWeather,inside:homeInside,plot:plotReturn});
}
function paintForestFireflies(scene,time){
 if(!activeForestFireflies()){scene.fireflyArt?.setVisible(false);return;}
 const cam=scene.cameras.main.worldView;
 const visible=DINO_FIREFLY_CLUSTERS.filter(x=>x+145>=cam.left&&x-145<=cam.right);
 if(!visible.length){scene.fireflyArt?.setVisible(false);return;}
 const g=scene.fireflyArt??=(scene.add.graphics().setName('forest-fireflies').setDepth(4.35));
 g.setVisible(true);
 if(time<(scene.fireflyNextPaint??0))return;scene.fireflyNextPaint=time+66;
 g.clear();
 const clock=worldWeatherClock(),reduce=reduceWindMotion(scene);
 const focus=nearestForestLights(player.x);
 const watching=!!scene.fireflyWatch;
 for(const center of visible)for(let i=0;i<9;i++){
  const p=fireflyPoint(center,i,clock,reduce),attending=focus===center;
  if(attending){p.light=Math.max(watching?.78:.62,p.light);g.fillStyle(0xe4f6a0,(watching?.21:.15)*p.light);g.fillCircle(p.x,p.y,watching?12:9);g.fillStyle(0xffffb3,.25*p.light);g.fillCircle(p.x,p.y,4.2);}
  g.fillStyle(0xd0e37e,.095*p.light);g.fillCircle(p.x,p.y,5.7+i%3);
  g.fillStyle(0xe4ee96,.23*p.light);g.fillCircle(p.x,p.y,3.8);
  g.fillStyle(0xfff0a2,.91*p.light);g.fillCircle(p.x,p.y,1.4+(i%3)*.35);
 }
}
function mountForestFireflyTap(scene){
 const hit=scene.add.zone(0,0,124,80).setDepth(4.36).setInteractive({useHandCursor:true});
 hit.input.enabled=false;
 hit.on('pointerdown',(_ptr,_x,_y,event)=>{
  const t=nearbyInteractionTarget(scene);
  if(t?.key!=='firefly'||t.x!==hit.x)return;
  event?.stopPropagation?.();startFireflyWatch(scene);updateNearbyInteractionHint(scene,scene.time.now);
 });
 scene.forestFireflyTap=hit;
}
function fireflyNearbyTarget(scene){
 if(scene.fireflyWatch||scene.mapRoute!=null||scene.neighborGame||scene.pendingNeighborGame||scene.bedWalk||
  !player.body?.blocked.down||Math.abs(player.body.velocity.x)>=48||specialAnim||
  Date.now()<(scene.careBeatUntil??0)||!canWatchFireflies(scene))return null;
 const x=nearestForestLights(player.x);
 return x==null?null:{key:'firefly',x,y:GROUND_Y-145};
}
function canWatchFireflies(scene){
 return !!scene&&!!player?.active&&!scene.scooter&&!isSleeping&&!petLife.sick&&meters.energy>=32&&
  meters.hunger>=30&&meters.thirst>=32&&nearForestLights(player.x)&&activeForestFireflies();
}
function startFireflyWatch(scene){
 if(!canWatchFireflies(scene)||scene.fireflyWatch)return;
 stopDinoReunion(scene);touchDirection=0;resetEdgeSteering();autoWalkDirection=0;
 notePetInteraction();player.setVelocityX(0).setAccelerationX(0);
 const lights=nearestForestLights(player.x);
 if(lights!=null&&Math.abs(player.x-lights)>8)player.setFlipX(player.x>lights);
 scene.greetingUntil=0;scene.greetingPending=false;scene.petComfortAt=null;
 scene.fireflyWatch={at:scene.time.now,x:player.x,recorded:false};
 nextAutoBehavior=Math.max(nextAutoBehavior,scene.time.now+FIREFLY_MOMENT_MS+500);
 toast('✨ '+petName+' se queda mirando las lucecitas.');
}
function stopFireflyWatch(scene=sceneRef){if(scene)scene.fireflyWatch=null;}
function updateFireflyWatch(scene,time,move){
 const r=scene.fireflyWatch;if(!r)return null;
 if(move||!canWatchFireflies(scene)||scene.mapRoute!=null||Math.abs(player.x-r.x)>22){stopFireflyWatch(scene);return null;}
 const elapsed=time-r.at;
 if(elapsed>=FIREFLY_MOMENT_MS){stopFireflyWatch(scene);return null;}
 if(elapsed>=FIREFLY_MEMORY_MS&&!r.recorded){
  r.recorded=true;
  if(!careMemory.albumFirefly){careMemory={...careMemory,albumFirefly:careCalendarDay()};renderDinoAlbum();saveProgress();}
 }
 return elapsed<1050?'dino-look-up':'dino-seated';
}
const LAKE_STONE_START=240,LAKE_STONE_END=1730;
const LAKE_STONE_BANKS=[{x:509,side:1},{x:1207,side:-1}];
const LAKE_STONE_ARCS=[{time:420,dx:94,lift:20},{time:310,dx:71,lift:22},{time:205,dx:47,lift:12}];
function lakeStoneDirection(x){
 if(x>=441&&x<=525)return 1;
 if(x>=1176&&x<=1260)return -1;
 return 0;
}
function lakeStoneFrame(x,side,time,surface,reduce=false){
 const start=x+side*25;
 let t=time-LAKE_STONE_START,from=start,impacts=[],cursor=LAKE_STONE_START;
 if(t<0)return {inHand:true,x:start-side*7,y:surface-34,impacts};
 for(const [i,arc] of LAKE_STONE_ARCS.entries()){
  const end=from+side*arc.dx;
  if(t<arc.time){
   const f=Math.max(0,t/arc.time),lift=reduce?arc.lift*.46:arc.lift;
   return {x:from+(end-from)*f,y:surface-(i===0?32*(1-f):0)-Math.sin(f*Math.PI)*lift,impacts};
  }
  t-=arc.time;cursor+=arc.time;impacts.push({x:end,at:cursor});from=end;
 }
 return {sink:true,impacts};
}
function canSkipLakeStone(scene){
 return !!scene&&!!player?.active&&!scene.scooter&&!homeInside&&!plotReturn&&!isSleeping&&!petLife.sick&&meters.energy>=32&&
  meters.hunger>=30&&meters.thirst>=32&&!!lakeStoneDirection(player.x)&&
  !activitySkyBlock('stones',worldSceneLight?.isDay,localWeather);
}
function mountLakeStoneBanks(scene){
 scene.lakeStoneBanks=LAKE_STONE_BANKS.map((bank,i)=>{
  const {x}=bank,y=GROUND_Y-5;
  const g=scene.add.graphics({x,y}).setDepth(1.48).setName('skipping-pebbles-'+i).setVisible(false);
  g.fillStyle(0x483a2d,.27);g.fillEllipse(0,0,49,12);
  for(const [a,b,w,base,light] of [[-13,-1,15,0x806956,0xb59c80],[-1,-3,19,0x988571,0xdbc7ad],[12,0,13,0x736359,0xc0ad98]]){
   g.fillStyle(base);g.fillEllipse(a,b,w,7.5);g.fillStyle(light,.88);g.fillEllipse(a-1,b-1.6,w*.70,2.4);
  }
  const hit=scene.add.zone(x,y-4,56,28).setDepth(2.6).setInteractive({useHandCursor:true});
  hit.input.enabled=false;
  hit.on('pointerdown',(_ptr,_x,_y,event)=>{
   const target=nearbyInteractionTarget(scene);
   if(target?.key!=='stones'||target.i!==i)return;
   event?.stopPropagation?.();startLakeStone(scene);updateNearbyInteractionHint(scene,scene.time.now);
  });
  return {x,g,hit};
 });
}
function syncLakeStoneBanks(scene){
 const open=!homeInside&&!plotReturn;
 for(const bank of scene.lakeStoneBanks??[]){
  const visible=open&&Math.abs(player.x-bank.x)<490;
  if(bank.g.visible!==visible)bank.g.setVisible(visible);
 }
}
function lakeStoneNearbyTarget(scene){
 if(Math.abs(player.x-LAKE_STONE_BANKS[0].x)>97&&Math.abs(player.x-LAKE_STONE_BANKS[1].x)>97)return null;
 if(scene.lakeStone||scene.lakeHerdWatch||scene.mapRoute!=null||scene.neighborGame||scene.pendingNeighborGame||scene.bedWalk||
  !player.body?.blocked.down||Math.abs(player.body.velocity.x)>=48||specialAnim||
  Date.now()<(scene.careBeatUntil??0)||!canSkipLakeStone(scene))return null;
 const i=lakeStoneDirection(player.x)>0?0:1;
 return {key:'stones',i,x:LAKE_STONE_BANKS[i].x,y:GROUND_Y-119};
}
function startLakeStone(scene){
 if(!canSkipLakeStone(scene)||scene.lakeStone)return;
 stopDinoReunion(scene);touchDirection=0;resetEdgeSteering();autoWalkDirection=0;
 const side=lakeStoneDirection(player.x);player.setVelocityX(0).setFlipX(side<0);
 scene.greetingPending=false;scene.greetingUntil=0;scene.petComfortAt=null;
 scene.lakeStone={at:scene.time.now,x:player.x,side,bounces:0};
 nextAutoBehavior=Math.max(nextAutoBehavior,scene.time.now+LAKE_STONE_END+600);
}
function stopLakeStone(scene=sceneRef){
 if(!scene?.lakeStone)return;
 scene.lakeStone=null;scene.lakeStoneArt?.clear().setVisible(false);
}
function updateLakeStone(scene,time,move){
 const r=scene.lakeStone;if(!r)return null;
 if(move||!canSkipLakeStone(scene)||scene.mapRoute!=null||Math.abs(player.x-r.x)>15){stopLakeStone(scene);return null;}
 const elapsed=time-r.at,surface=LAKE_SURFACE_Y-1;
 if(elapsed>=LAKE_STONE_END){
  stopLakeStone(scene);
  if(!careMemory.albumLakeStone){careMemory={...careMemory,albumLakeStone:careCalendarDay()};renderDinoAlbum();saveProgress();}
  return null;
 }
 const g=scene.lakeStoneArt??=(scene.add.graphics().setName('lake-skipping-stone').setDepth(DINO_FRONT_DEPTH+.24));
 const f=lakeStoneFrame(r.x,r.side,elapsed,surface,reduceWindMotion(scene));r.bounces=f.impacts.length;
 g.clear().setVisible(true);
 if(!f.sink){
  g.fillStyle(0x655747,1);g.fillEllipse(f.x,f.y,10,5.9);
  g.fillStyle(0xcfbd9a,.92);g.fillEllipse(f.x-1,f.y-1.6,6.7,2.4);
 }
 for(const bounce of f.impacts){
  const a=(elapsed-bounce.at)/525;if(a>1)continue;
  g.lineStyle(1.48,0xe6f8e9,.9*(1-a));g.strokeEllipse(bounce.x,surface,5+a*50,2+a*10);
  g.lineStyle(.85,0xa0e0df,.77*(1-a));g.strokeEllipse(bounce.x,surface+2,3+a*35,1+a*8);
  if(a<.6)for(let i=0;i<4;i++){
   const h=Math.sin(a/.6*Math.PI)*(5+i*2);
   g.fillStyle(0xd9fff3,.94*(1-a));g.fillEllipse(bounce.x+(i-1.5)*(3+a*10),surface-h,2.8,3.8);
  }
 }
 return elapsed<510?'dino-play':'dino-idle';
}
const FOSSIL_DIG_X=9540;
const FOSSIL_SHAPES={
 concha:{name:'Concha',path:'M32 29C28 36 17 36 10 29S7 13 14 9s17-2 19 6-4 13-9 12-6-5-3-7 6 0 4 2'},
 helecho:{name:'Helecho',path:'M10 34Q18 19 32 7M14 28Q5 25 8 20Q16 20 17 24M20 21Q12 17 14 13Q21 12 23 17M25 15Q19 11 22 7Q28 8 28 11M16 25Q25 23 28 27Q25 31 16 28M23 18Q31 15 34 19Q32 24 24 21'},
 huella:{name:'Huella',path:'M15 31q-4 5-7 0-3-3 1-7l5-4-4-7q-2-5 2-6 2 0 6 7l2 3 2-10q1-4 4-3 5 1 1 13l6-3q4-3 6 1 1 3-4 6l-8 4 1 5q0 5-5 5-3 0-6-6z'}
};
let fossilDig=null;
function makeFossilDig(rand=Math.random){
 const tiles=[...Object.keys(FOSSIL_SHAPES),null,null,null];
 for(let i=tiles.length-1;i>0;i--){const j=Math.floor(rand()*(i+1));[tiles[i],tiles[j]]=[tiles[j],tiles[i]];}
 return tiles.map(kind=>({kind,brushed:0}));
}
function brushFossil(tiles,index){
 const tile=tiles[index];
 if(!tile||tile.brushed>=2||tiles.filter(t=>t.kind&&t.brushed===2).length===3)return {changed:false};
 tile.brushed++;
 const found=tiles.filter(t=>t.kind&&t.brushed===2).length;
 return {changed:true,found,done:found===3,kind:tile.brushed===2?tile.kind:null,brushed:tile.brushed};
}
function insideFossilSite(x){return x>=9330&&x<=9760;}
function canSearchFossils(s){
 return !!s&&!!player?.active&&player.body?.blocked.down&&insideFossilSite(player.x)&&!s.scooter&&
  !s.bedWalk&&!s.neighborGame&&!s.pendingNeighborGame&&!s.hillRace&&s.mapRoute==null&&
  !homeInside&&!plotReturn&&!isSleeping&&!petLife.sick&&meters.energy>=30&&meters.hunger>=30&&meters.thirst>=30;
}
function mountFossilGround(scene){
 const g=scene.add.graphics({x:FOSSIL_DIG_X,y:GROUND_Y-5}).setDepth(1.48).setName('fossil-ground').setVisible(false);
 g.fillStyle(0x56372b,.32);g.fillEllipse(0,0,124,27);
 g.fillStyle(0x9d613f,.72);g.fillEllipse(-1,-3,112,22);
 for(const [x,y,w,tone] of [[-41,-1,22,0xc88956],[-12,-5,30,0xd19a62],[22,-3,25,0xbb794d],[42,0,13,0xa56848]]){
  g.fillStyle(0x603e34,.52);g.fillEllipse(x+2,y+2,w,11);
  g.fillStyle(tone);g.fillEllipse(x,y,w,12);
  g.lineStyle(1.25,0xe6b77e,.82);g.beginPath();g.moveTo(x-w*.28,y+1);g.lineTo(x-w*.09,y-2);g.lineTo(x+w*.16,y-3);g.strokePath();
 }
 // A half-buried shell is a physical landmark, not an on-screen label.
 g.lineStyle(1.4,0xf6d8a4,.94);g.beginPath();
 g.arc(-13,-5,4.2,-2.8,.85,false);g.arc(-13,-5,2.4,.85,-2.7,true);g.strokePath();
 const hit=scene.add.zone(FOSSIL_DIG_X,GROUND_Y-10,116,29).setDepth(2.6).setInteractive({useHandCursor:true});
 hit.input.enabled=false;
 hit.on('pointerdown',(_ptr,_x,_y,event)=>{
  if(nearbyInteractionTarget(scene)?.key!=='fossils')return;
  event?.stopPropagation?.();openFossils(scene);
 });
 scene.fossilGround={g,hit};
}
function syncFossilGround(scene){
 const view=scene.fossilGround;if(!view)return;
 const visible=!homeInside&&!plotReturn&&Math.abs(player.x-FOSSIL_DIG_X)<540;
 if(view.g.visible!==visible)view.g.setVisible(visible);
}
function fossilTileArt(kind){
 const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
 svg.setAttribute('viewBox','0 0 43 43');svg.setAttribute('aria-hidden','true');
 path.setAttribute('d',FOSSIL_SHAPES[kind].path);svg.append(path);return svg;
}
function paintFossilDig(line){
 const run=fossilDig,grid=$('#fossilTiles');if(!run||!grid)return;
 if(!grid.children.length)for(let i=0;i<run.tiles.length;i++){
  const b=document.createElement('button');b.type='button';b.dataset.fossilTile=i;grid.append(b);
 }
 for(let i=0;i<run.tiles.length;i++){
  const b=grid.children[i],tile=run.tiles[i],open=tile.brushed===2,kind=open?tile.kind:null;
  b.setAttribute('aria-disabled',String(open||run.done));
  b.setAttribute('aria-label','Piedra '+(i+1)+' · '+(kind?FOSSIL_SHAPES[kind].name:open?'sin fósil':tile.brushed?'medio cepillada':'con polvo')+(run.hint===i?' · pista de Dino':''));
  b.dataset.hint=String(run.hint===i);
  if(b.dataset.brushed===String(tile.brushed)&&b.dataset.kind===(kind??''))continue;
  b.dataset.brushed=tile.brushed;b.dataset.kind=kind??'';b.dataset.found=String(!!kind);
  if(kind)b.replaceChildren(fossilTileArt(kind));
  else{const mark=document.createElement('span');mark.className='fossil-sand';mark.setAttribute('aria-hidden','true');mark.textContent=open?'·':tile.brushed?'⋰':'· · ·';b.replaceChildren(mark);}
 }
 if($('#fossilStatus').textContent!==line)$('#fossilStatus').textContent=line;
 $('#fossilHint').hidden=run.done;$('#fossilAgain').hidden=!run.done;
 $('#fossilInvite').hidden=!canInviteCoopFossils()||!run.done&&run.tiles.some(t=>t.brushed>0);
}
function startFossilDig(){
 fossilDig={tiles:makeFossilDig(),hint:-1,done:false};
 paintFossilDig('Cepilla dos veces cada piedra para retirar el polvo. Hay tres fósiles.');
}
function openFossils(s){
 const panel=$('#fossilPanel');if(!panel||!panel.hidden||!canSearchFossils(s))return;
 stopDinoReunion(s);stopDinoWash(s);stopDinoMealVisual(s);resetEdgeSteering();
 touchDirection=0;autoWalkDirection=0;s.petTouch=null;player.setVelocityX(0).setAccelerationX(0);
 startFossilDig();panel.hidden=false;updateNearbyInteractionHint(s,s.time.now);$('#closeFossils')?.focus();syncTelegramBackButton();
}
function closeFossilDig(restoreFocus=true){
 const panel=$('#fossilPanel');if(!panel||panel.hidden)return;
 fossilDig=null;panel.hidden=true;if(restoreFocus)$('#zone')?.focus();syncTelegramBackButton();
}
function giveFossilHint(){
 const run=fossilDig;if(!run||run.done)return;
 run.hint=run.tiles.findIndex(t=>t.kind&&t.brushed<2);
 if(run.hint>=0)paintFossilDig(petName+' señala la piedra '+(run.hint+1)+' con el hocico.');
}
function pickFossilTile(index){
 const run=fossilDig;if(!run||run.done)return;
 const step=brushFossil(run.tiles,index);if(!step.changed)return;
 if(step.kind&&run.hint===index)run.hint=-1;
 run.done=step.done;
 if(step.done){
  if(!careMemory.albumFossils){careMemory={...careMemory,albumFossils:careCalendarDay()};renderDinoAlbum();saveProgress();}
  paintFossilDig('¡Encontrasteis los tres fósiles!');$('#fossilAgain')?.focus();return;
 }
 paintFossilDig(step.kind?FOSSIL_SHAPES[step.kind].name+' al descubierto. Lleváis '+step.found+' de 3.':step.brushed===1?'Se desprende el polvo. Cepilla otra vez.':'No había fósil en esa piedra.');
}
const CAVE_MEMORY_X=12800;
const CAVE_COLORS={azul:'Azul',verde:'Verde',violeta:'Violeta'};
function makeCaveSequence(length=3,rng=Math.random){
 const keys=Object.keys(CAVE_COLORS),seq=[];
 for(let i=0;i<Math.max(3,Math.min(5,length));i++){
  const pool=keys.filter(k=>k!==seq.at(-1));seq.push(pool[Math.min(pool.length-1,Math.floor(rng()*pool.length))]);
 }
 return seq;
}
function caveSequencePick(sequence,index,key){
 if(sequence[index]!==key)return 'miss';
 return index+1>=sequence.length?'win':'next';
}
let caveMemory=null;
function canPlayCaveMemory(scene){
 return !!scene&&!!player?.active&&player?.body?.blocked.down&&player.x>=12570&&player.x<=13010&&
  !scene.scooter&&!scene.neighborGame&&scene.mapRoute==null&&!homeInside&&!plotReturn&&!isSleeping&&!petLife.sick&&
  meters.energy>=30&&meters.hunger>=30&&meters.thirst>=30;
}
function mountCaveMemoryCrystals(scene){
 const x=CAVE_MEMORY_X,y=GROUND_Y-5;
 const g=scene.add.graphics({x,y}).setDepth(1.63).setName('memory-crystal-outcrop').setVisible(false);
 const glow=scene.add.ellipse(x,y-16,135,52,0x8dbbf7,.16).setDepth(1.59).setVisible(false);
 g.fillStyle(0x302b4d,.4);g.fillEllipse(0,0,131,19);
 for(const [a,w,h,body,shade,light] of [
  [-43,15,27,0x5782af,0x365374,0x8fcbef],[-26,16,42,0x4c94bc,0x3e608b,0xadecf5],
  [-2,22,55,0x5ca7a1,0x396f7b,0xc0f7df],[26,18,42,0x8968b8,0x5f4b89,0xe1b4ff],
  [43,15,26,0x605e9b,0x464471,0xa5a4ec]]){
  const half=w*.53,k=a+w*.13;
  g.fillStyle(body);g.fillPoints([{x:a-half,y:0},{x:a-half,y:-h*.69},{x:k,y:-h},{x:a+half,y:-h*.62},{x:a+half,y:0}],true);
  g.fillStyle(shade);g.fillPoints([{x:k,y:-h},{x:a+half,y:-h*.62},{x:a+half,y:0},{x:k,y:-3}],true);
  g.lineStyle(1.3,light,.92);g.beginPath();g.moveTo(a-half,-h*.69);g.lineTo(k,-h);g.lineTo(k,-6);g.strokePath();
 }
 const hit=scene.add.zone(x,y-26,115,62).setDepth(2.6).setInteractive({useHandCursor:true});
 hit.input.enabled=false;
 hit.on('pointerdown',(_ptr,_x,_y,event)=>{
  if(nearbyInteractionTarget(scene)?.key!=='crystals')return;
  event?.stopPropagation?.();openCaveMemory(scene,true);
 });
 scene.caveMemoryCrystals={g,glow,hit};
}
function syncCaveMemoryCrystals(scene,time){
 const view=scene.caveMemoryCrystals;if(!view)return;
 const visible=!homeInside&&!plotReturn&&Math.abs(player.x-CAVE_MEMORY_X)<570;
 if(view.g.visible!==visible){view.g.setVisible(visible);view.glow.setVisible(visible);}
 if(visible)view.glow.setAlpha(reduceWindMotion(scene)?.21:.18+.07*(1+Math.sin(time/535)));
}
function caveTiles(){return document.querySelectorAll('[data-cave-crystal]');}
function renderCaveMemory(line,key=null){
 const board=$('#caveMemoryPanel'),status=$('#caveMemoryStatus'),repeat=$('#caveMemoryRepeat');
 if(!board||!caveMemory)return;
 board.dataset.phase=caveMemory.phase;
 if(status)status.textContent=line;
 for(const tile of caveTiles()){
  tile.dataset.lit=String(tile.dataset.caveCrystal===key);
  tile.setAttribute('aria-disabled',String(caveMemory.phase!=='input'));
 }
 if(repeat){repeat.disabled=caveMemory.phase==='watch';repeat.textContent=caveMemory.phase==='win'?'Otra secuencia':'Ver otra vez';}
}
function showCaveSequence(){
 const run=caveMemory;if(!run)return;
 clearTimeout(run.timer);run.phase='watch';run.index=0;
 const next=i=>{
  if(caveMemory!==run)return;
  if(i>=run.sequence.length){
   run.phase='input';renderCaveMemory('Tu turno: toca los '+run.sequence.length+' cristales en el mismo orden.');return;
  }
  const key=run.sequence[i];renderCaveMemory('Observa: '+CAVE_COLORS[key],key);
  run.timer=setTimeout(()=>{
   if(caveMemory!==run)return;
   renderCaveMemory('Observa la secuencia…');
   run.timer=setTimeout(()=>next(i+1),190);
  },630);
 };
 renderCaveMemory('Observa la secuencia…');run.timer=setTimeout(()=>next(0),450);
}
function openCaveMemory(scene,worldEntry=false){
 if(!canPlayCaveMemory(scene)){toast('💎 Acércate a los cristales a pie para jugar.');return;}
 const panel=$('#caveMemoryPanel');if(!panel?.hidden)return;
 stopDinoReunion(scene);touchDirection=0;resetEdgeSteering();autoWalkDirection=0;scene.petTouch=null;
 player.setVelocityX(0).setAccelerationX(0);
 caveMemory={sequence:makeCaveSequence(3),index:0,phase:'watch',timer:null,worldEntry};
 panel.hidden=false;updateNearbyInteractionHint(scene,scene.time.now);$('#closeCaveMemory')?.focus();syncTelegramBackButton();
 showCaveSequence();
}
function chooseCaveCrystal(key){
 const run=caveMemory;if(!run||run.phase!=='input'||!Object.hasOwn(CAVE_COLORS,key))return;
 const result=caveSequencePick(run.sequence,run.index,key);
 if(result==='miss'){
  run.phase='miss';renderCaveMemory('Casi. Puedes volver a ver el mismo orden.');playDinoSound('roundLoss','trail',.83);return;
 }
 run.index++;
 if(result==='win'){
  run.phase='win';renderCaveMemory('¡Lo conseguiste! Repetiste la secuencia completa.',key);playDinoSound('roundWin');
  if(!careMemory.albumCrystal){careMemory={...careMemory,albumCrystal:careCalendarDay()};renderDinoAlbum();saveProgress();}
  return;
 }
 renderCaveMemory('Bien: '+run.index+' de '+run.sequence.length+'. Sigue.',key);playDinoSound('crystalTouch');
}
function repeatCaveMemory(){
 if(!caveMemory||caveMemory.phase==='watch')return;
 if(caveMemory.phase==='win')caveMemory.sequence=makeCaveSequence(caveMemory.sequence.length+1);
 showCaveSequence();
}
function closeCaveMemory(restore=true){
 const panel=$('#caveMemoryPanel');if(!panel||panel.hidden)return;
 const worldEntry=caveMemory?.worldEntry;clearTimeout(caveMemory?.timer);caveMemory=null;panel.hidden=true;
 if(restore)$(worldEntry?'#zone':'#openDinoPlan')?.focus();syncTelegramBackButton();
}
const HILL_RACE_COUNT_MS=3000,HILL_RACE_MAX_MS=18500;
function hillRaceCourse(x,neighborX,adultSpeed){
 const end=Math.min(3495,Math.max(3270,x+470));
 const pace=Math.max(124,Math.min(245,(end-neighborX)/((end-x)/adultSpeed+.72)));
 return {end,pace};
}
function hillRaceNumber(ms){return Math.max(0,Math.ceil(ms/1000));}
function hillRaceNeighbor(scene){
 if(!scene||scene.hillRace||scene.scooter||scene.neighborGame||scene.pendingNeighborGame||scene.mapRoute!=null||homeInside||plotReturn||isSleeping||
    !player?.body?.blocked.down||player.x<2580||player.x>3080||petLife.sick||meters.energy<38||meters.hunger<32||meters.thirst<34||
    activitySkyBlock('hillrace',worldSceneLight?.isDay,localWeather))return null;
 return npcs.find(n=>n.name==='Luna'&&n.obj?.active&&!n.joinedGame&&Math.abs(n.obj.x-player.x)<=134&&scene.time.now>=(n.noPrankUntil??0))??null;
}
function hillRaceNearbyTarget(scene){
 if(specialAnim||Date.now()<(scene.careBeatUntil??0)||scene.bedWalk||Math.abs(player.body.velocity.x)>=48)return null;
 const luna=hillRaceNeighbor(scene);
 return luna?.obj.visible?{key:'hillrace',x:luna.obj.x,y:GROUND_Y-128}:null;
}
function hillRaceHud(text){
 const hud=$('#hillRaceHud'),status=$('#hillRaceStatus');if(!hud||!status)return;
 hud.hidden=!text;if(status.textContent!==text)status.textContent=text;
}
function startHillRace(scene){
 const n=hillRaceNeighbor(scene);if(!n){toast('🏁 Acércate a Luna durante el día para correr.');return;}
 stopDinoReunion(scene);stopFireflyWatch(scene);stopLakeStone(scene);stopDinoWash(scene);stopDinoMealVisual(scene);
 notePetInteraction();touchDirection=0;resetEdgeSteering();autoWalkDirection=0;specialAnim='';specialAnimUntil=0;
 player.setVelocityX(0).setAccelerationX(0).setFlipX(false);
 scene.petTouch=null;scene.greetingUntil=0;scene.greetingPending=false;scene.petComfortAt=null;
 const pace={Bebé:260,Joven:310,Adulto:290,Anciano:205}[ageInfo().stage];
 const course=hillRaceCourse(player.x,n.obj.x,pace);
 const flag=scene.add.graphics().setName('hill-race-finish').setDepth(3.35);
 flag.lineStyle(3,0x76513c,1);flag.lineBetween(course.end,GROUND_Y+2,course.end,GROUND_Y-49);
 for(let i=0;i<6;i++){
  flag.fillStyle(i%2?0x264944:0xffefc6,1);
  flag.fillRect(course.end+(i%3)*8,GROUND_Y-49+Math.floor(i/3)*8,8,8);
 }
 n.joinedGame=true;n.obj.setVelocityX(0).setFlipX(false);npcGameAnimation(n,'idle');
 scene.hillRace={n,startX:player.x,goAt:scene.time.now+HILL_RACE_COUNT_MS,opponentAt:null,flag,...course};
 nextAutoBehavior=Math.max(nextAutoBehavior,scene.time.now+HILL_RACE_MAX_MS+HILL_RACE_COUNT_MS);
 hillRaceHud('🏁 Con Luna · 3');updateNearbyInteractionHint(scene,scene.time.now);syncTelegramBackButton();
}
function stopHillRace(scene=sceneRef,result=null){
 const race=scene?.hillRace;if(!race)return;
 scene.hillRace=null;race.flag?.destroy();
 const n=race.n;
 n.joinedGame=false;n.nextThink=0;
 if(n.obj?.active){n.obj.setVelocityX(0);n.x=n.obj.x;n.target=n.x;n.intent='idle';n.arrived=true;n.replanAt=scene.time.now+2800;npcGameAnimation(n,'idle');}
 hillRaceHud('');syncTelegramBackButton();
 if(result){
  if(!careMemory.albumLunaRace){careMemory={...careMemory,albumLunaRace:careCalendarDay()};renderDinoAlbum();saveProgress();}
  toast(result==='win'?'🏁 ¡Llegaste primero! Luna ya quiere otra vuelta.':'🏁 Luna llegó primero. ¡Bien corrido!');
 }
}
function updateHillRace(scene,time){
 const r=scene.hillRace;if(!r)return false;
 const n=r.n;
 if(homeInside||plotReturn||isSleeping||petLife.sick||scene.scooter||scene.mapRoute!=null||!n.obj?.active||
    dinoRainNow(localWeather)||player.x<r.startX-125||time>r.goAt+HILL_RACE_MAX_MS){stopHillRace(scene);return false;}
 if(time<r.goAt){hillRaceHud('🏁 Con Luna · '+hillRaceNumber(r.goAt-time));return true;}
 if(n.obj.x>=r.end){
  if(r.opponentAt===null)r.opponentAt=time;
  n.obj.setVelocityX(0);npcGameAnimation(n,'idle');
 }else{
  n.obj.setVelocityX(r.pace*(.94+.06*Math.sin((time-r.goAt)/520)));
  npcGameAnimation(n,'walk');
 }
 if(player.x>=r.end){stopHillRace(scene,r.opponentAt===null?'win':'finish');return false;}
 hillRaceHud(r.opponentAt===null?'🏁 ¡Ya! Mantén pulsada la flecha derecha.':'🏁 Luna llegó. ¡La bandera está delante!');
 return false;
}
function paintRainOnGlass(scene,time){
 const visible=homeInside&&scene.roomWall&&rainHasWindow(guestShelter?readShelter(guestShelter.look).appearance.type:shelterAppearance.type)&&(activeRoomFinish().curtain==='none'||activeRoomFinish().open)&&dinoRainNow(localWeather);
 if(!visible){scene.rainGlass?.setVisible(false);return;}
 const g=scene.rainGlass??=(scene.add.graphics().setDepth(2.43).setName('dino-rain-glass'));
 g.setVisible(true);
 const lite=lighterDinoEffects();
 if(lite===scene.rainGlassLite&&time<(scene.nextRainGlass??0))return;
 scene.rainGlassLite=lite;scene.nextRainGlass=time+(lite?150:52);g.clear();
 const wall=scene.roomWall,baseX=scene.homeInterior.x+wall.x-wall.displayWidth/2,baseY=scene.homeInterior.y+wall.y;
 const sx=wall.displayWidth/660,sy=wall.displayHeight/261;
 g.lineStyle(1.25,0xe1f8f2,.57);
 for(const left of [70,474])for(let i=0;i<(lite?3:8);i++){
  const u=(i*(lite?28:17)+2)%80+12,from=9+(i*29+time*(.023+(i%3)*.008))%68;
  if(u>52&&u<62||Math.abs(from-42)<3)continue;
  const x=baseX+(left+u)*sx,y=baseY+(59+from)*sy;
  g.beginPath();g.moveTo(x,y);g.lineTo(x-1.6,y+(4+i%4)*sy);g.strokePath();
 }
}
const LITTER_X=1325,POTTY_INTERVAL=2*3600000;let poopCount=0,nextPottyAt=Date.now()+POTTY_INTERVAL;
let inventory=0, actionLock=false, crouching=false, currentMood='Contento', moodIcon=null, nextPetThought=0, pendingChallenge=null,outgoingChallenge=null;
let homeInside=false,homeReturnX=1600,insideWorldX=1600,placeChangedAt=0,localWeather=null,weatherTimer=null,homeDecor={rug:true,plant:true,lamp:true,toy:true,shelf:true},homeDecorPositions={rug:{x:1600,y:423},plant:{x:1390,y:400},lamp:{x:1830,y:287},toy:{x:1570,y:407},shelf:{x:1435,y:303}};
let nextAutoJump=0,nextAutoBehavior=0,nextBlinkAt=0,autoWalkDirection=0,autoWalkUntil=0,savedWorldX=110,lastActivity='idle',gems=0,dailyQuest=null,liveSocket=null,liveRoom='world:dinomundo',plotReturn=null,livePeers={},peerSprites={},liveRetry=null,lastNetSend=0,lastNetX=-1,lastNetY=-1,lastNetState='',lastNetFacing=null,lastNetCrouching=null,specialAnim='',specialAnimUntil=0,onlineRegistered=false,lastNearbyNpc='';

const WEATHER_LABELS={0:'☀️ Despejado',1:'🌤️ Poco nuboso',2:'⛅ Parcialmente nublado',3:'☁️ Nublado',45:'🌫️ Niebla',48:'🌫️ Niebla',51:'🌦️ Llovizna',53:'🌦️ Llovizna',55:'🌧️ Llovizna intensa',56:'🌧️ Llovizna helada',57:'🌧️ Llovizna helada',61:'🌧️ Lluvia',63:'🌧️ Lluvia',65:'🌧️ Lluvia fuerte',66:'🌧️ Lluvia helada',67:'🌧️ Lluvia helada',71:'❄️ Nieve',73:'❄️ Nieve',75:'❄️ Nevada intensa',77:'❄️ Granizo',80:'🌦️ Chubascos',81:'🌧️ Chubascos',82:'⛈️ Chubascos fuertes',85:'🌨️ Nieve',86:'🌨️ Nevada',95:'⛈️ Tormenta',96:'⛈️ Tormenta con granizo',99:'⛈️ Tormenta fuerte'};
const WORLD_WEATHER_POLL_MS=42000;
let sharedWeather=null,weatherAnchorMs=0,weatherAnchorTick=0,weatherRequest=null,worldSceneLight=null,hasWorldWeatherError=false;
const weatherTickNow=()=>globalThis.performance?.now?.()??Date.now();
function sharedWeatherAt(snapshot,now){
 if(!snapshot)return {sample:null,isDay:null,window:null};
 const periods=Array.isArray(snapshot.solar)?snapshot.solar:[];
 const window=periods.find(v=>Array.isArray(v)&&now>=v[0]&&now<v[1])??null;
 const candidate=now<snapshot.effectiveAt?(snapshot.previous||null):snapshot.latest;
 const sample=candidate&&now-candidate.observedAt<=snapshot.maxAgeMs?candidate:null;
 return {sample,isDay:periods.length?!!window:null,window};
}
function worldWeatherClock(){return sharedWeather?weatherAnchorMs+Math.max(0,weatherTickNow()-weatherAnchorTick):Date.now();}
function updateSharedWeather(){
 const info=sharedWeatherAt(sharedWeather,worldWeatherClock()),previous=localWeather;
 localWeather=info.sample;worldSceneLight=info;
 if(previous!==localWeather){
  sceneRef?.applyLocalWeather(localWeather);
 }
 const hud=$('#weatherHud');
 if(hud){
  const light=info.isDay===null?'':info.isDay?'☀️ Día · ':'🌙 Noche · ';
  const label=localWeather?(localWeather.weather_code===0&&info.isDay===false?'Cielo despejado':(WEATHER_LABELS[localWeather.weather_code]||'Clima compartido')):'';
  const air=localWeather?.temperature_2m==null?'':' · '+Math.round(localWeather.temperature_2m)+'°C';
  const speed=localWeather?.wind_speed_10m==null?'':' · 💨 '+Math.round(localWeather.wind_speed_10m)+' km/h';
  const text=light+(label?label+air+speed:sharedWeather||hasWorldWeatherError?'Valencia · sin datos recientes':'Sincronizando clima…');
  if(hud.textContent!==text)hud.textContent=text;
 }
}
async function fetchSharedWeather(){
 if(weatherRequest)return weatherRequest;
 const sent=weatherTickNow();
 weatherRequest=(async()=>{
  try{
   const response=await fetch('/api/world/weather',{cache:'no-store',signal:globalThis.AbortSignal?.timeout?.(8500)});
   if(!response.ok)throw Error('Clima HTTP '+response.status);
   const payload=await response.json(),received=weatherTickNow();
   if(payload.version!==1||!Number.isFinite(payload.serverNow)||!Array.isArray(payload.solar))throw Error('Reloj compartido no válido');
   sharedWeather=payload;weatherAnchorTick=received;weatherAnchorMs=payload.serverNow+Math.min(1500,(received-sent)/2);
   hasWorldWeatherError=false;
  }catch(e){hasWorldWeatherError=true;}
  finally{updateSharedWeather();weatherRequest=null;}
 })();
 return weatherRequest;
}
async function showWorldWeather(){
 await fetchSharedWeather();
 if(!localWeather){toast('🌦️ Clima de Valencia: no hay una observación reciente.');return;}
 const hour=new Intl.DateTimeFormat('es-ES',{timeZone:'Europe/Madrid',hour:'2-digit',minute:'2-digit'}).format(localWeather.observedAt);
 const label=localWeather.weather_code===0?'Cielo despejado':WEATHER_LABELS[localWeather.weather_code]||'Clima compartido';
 toast('🌦️ Valencia · '+label+' · '+hour+' · Observación del aeropuerto (NOAA/NWS)');
}

const ROOM_CATALOG={
 bed:['🛏️ Cama',152,52,1780,390,'fixed'],bowl:['💧 Cuenco',74,29,1490,404,'fixed'],litter:['🧺 Bandeja',106,52,1325,401,'fixed'],
 sofa:['🛋️ Sofá',152,70,1650,393,'floor'],table:['🪵 Mesa',97,64,1560,397,'floor'],chair:['🪑 Silla',56,70,1510,384,'floor'],
 dresser:['🗄️ Cómoda',91,73,1800,390,'floor'],basket:['🧺 Cesta',68,50,1450,407,'floor'],
 picture:['🖼️ Cuadro',76,59,1600,239,'wall'],clock:['🕰️ Reloj',50,50,1700,220,'wall'],
 rug:['🧶 Alfombra',264,38,1600,423,'floor'],plant:['🪴 Planta',87,107,1390,400,'floor'],
 lamp:['💡 Lámpara',85,116,1830,373,'floor'],toy:['🧸 Juguete',38,35,1570,407,'floor'],shelf:['📚 Estantería',110,75,1435,303,'wall']
};
const ROOM_PAINT={original:['Original',null],ivory:['Marfil','#ecdfc3','#ab967e'],sage:['Salvia','#b7cba3','#6e886a'],clay:['Terracota','#da9a7f','#ad6654'],sky:['Azul humo','#9ebdce','#667f98'],lavender:['Lavanda','#c7b4d7','#887791']};
const ROOM_FLOORS={wood:['Madera clara','#ac8a65','#665246'],dark:['Nogal','#896846','#483626'],tile:['Baldosa','#c2b9a5','#8d887d'],stone:['Piedra','#979c99','#657271']};
const ROOM_CURTAINS={none:['Sin cortina'],linen:['Lino','#e9d8b5','#b89566'],forest:['Verde','#8faf83','#40664d'],rose:['Arcilla','#d59c8d','#9f615d'],blue:['Azul','#94b6ce','#52778c']};
const FURNITURE_COLORS={
 original:['Original',null],fawn:['Arena',0xb49571],mint:['Salvia',0x719489],blue:['Azul',0x678cad],
 rose:['Rosa arcilla',0xc48a87],plum:['Ciruela',0x9b7a99],gold:['Mostaza',0xc39a52],teal:['Petróleo',0x4f8283]
};
let furnitureColors={},roomColorPicker=false;
function validFurnitureColor(key){return Object.hasOwn(FURNITURE_COLORS,key)?key:'original';}
function roomItemColor(key){return validFurnitureColor((guestShelter?guestShelter.look.colors:furnitureColors)?.[key]);}
function roomColorTone(color,fallback,shade=0){
 const base=FURNITURE_COLORS[color]?.[1];if(base==null)return fallback;
 const channel=v=>Math.round(shade<0?v*(1+shade):v+(255-v)*shade);
 return (channel((base>>16)&255)<<16)|(channel((base>>8)&255)<<8)|channel(base&255);
}
let homeFinish={wall:'original',floor:'wood',curtain:'none',length:'long',open:true,lampOn:true};
let homeDecorEditedAt=0,homeDecorHistory=[],roomSelection='bed',roomDecorTab='furniture';
const ROOM_DESIGNS={
 forest:{label:'🌿 Bosque',finish:{wall:'sage',floor:'dark',curtain:'linen',length:'long',open:true},items:{sofa:true,basket:true,picture:true},colors:{sofa:'mint',rug:'fawn',bed:'teal',plant:'gold'},positions:{sofa:{x:1610,y:393},basket:{x:1865,y:407},picture:{x:1600,y:232}}},
 coast:{label:'🌊 Costa',finish:{wall:'sky',floor:'tile',curtain:'blue',length:'short',open:true},items:{chair:true,table:true,clock:true},colors:{bed:'blue',chair:'teal',table:'fawn',rug:'blue'},positions:{table:{x:1620,y:398},chair:{x:1705,y:389},clock:{x:1600,y:230}}}
};
const ROOM_DEFAULT_ITEMS=['rug','plant','lamp','toy','shelf'];
const roomSlots=[null,null,null];
let roomSlotIndex=0,roomSlotReplace=-1,roomSlotsLoading=false,roomSlotsLoaded=false,roomSlotStatus='';
const roomSlotKey=i=>'dinomundo-room-design-v1-'+(i+1);
function readRoomSlot(raw){
 try{const item=JSON.parse(raw||'null');return item?.layout?.items&&item.layout.finish&&Number.isFinite(item.at)?item:null;}catch(_){return null;}
}
function loadRoomSlots(){
 if(capuSyncActive||roomSlotsLoaded)return;
 roomSlotsLoaded=true;
 for(let i=0;i<3;i++){try{roomSlots[i]=readRoomSlot(localStorage.getItem(roomSlotKey(i)));}catch(_){}}
 if(!telegramCloud()?.getItem)return;
 roomSlotsLoading=true;let pending=3;
 for(let i=0;i<3;i++)boundedCloudCall(done=>cloudGet(roomSlotKey(i),done),(err,raw)=>{
  const remote=!err&&readRoomSlot(raw);
  if(remote&&(!roomSlots[i]||remote.at>roomSlots[i].at)){
   roomSlots[i]=remote;try{localStorage.setItem(roomSlotKey(i),raw);}catch(_){}
  }
  if(--pending<=0){roomSlotsLoading=false;if(decorMode()&&roomDecorTab==='designs')renderRoomDecorTools();}
 });
}
function storeRoomSlot(){
 if(!decorMode()||roomSlotsLoading)return;
 const i=roomSlotIndex;
 if(roomSlots[i]&&roomSlotReplace!==i){roomSlotReplace=i;roomSlotStatus='Pulsa «Reemplazar» para sobrescribir este diseño.';renderRoomDecorTools();return;}
 const data={at:Date.now(),layout:decorSnapshot()},raw=JSON.stringify(data);
 if(capuSyncActive){
  roomSlotStatus='Guardando diseño…';renderRoomDecorTools();
  capuSyncPart('design-'+(i+1),data).then(ok=>{
   if(ok){roomSlots[i]=data;roomSlotReplace=-1;roomSlotStatus='Diseño '+(i+1)+' sincronizado.';}
   else roomSlotStatus='No se ha podido sincronizar este diseño.';
   if(decorMode())renderRoomDecorTools();
  });
  return;
 }
 let stored=false;try{localStorage.setItem(roomSlotKey(i),raw);stored=true;}catch(_){}
 roomSlots[i]=data;roomSlotReplace=-1;
 roomSlotStatus=stored?'Diseño '+(i+1)+' guardado.':'Disponible durante esta partida.';
 renderRoomDecorTools();
 if(telegramCloud()?.setItem)cloudSet(roomSlotKey(i),raw,err=>{
  if(!stored&&!err){roomSlotStatus='Diseño '+(i+1)+' guardado.';if(decorMode())renderRoomDecorTools();}
 });
}
function applyRoomSlot(){
 if(!decorMode()||!roomSlots[roomSlotIndex])return;
 rememberDecorUndo();restoreRoomDecor(roomSlots[roomSlotIndex].layout,true);
 roomSlotReplace=-1;roomSlotStatus='Diseño '+(roomSlotIndex+1)+' aplicado. Puedes deshacerlo.';saveHomeDecor();
}
function applyRoomTheme(key){
 const theme=ROOM_DESIGNS[key];if(!theme||!decorMode())return;
 rememberDecorUndo();
 restoreRoomDecor({items:Object.fromEntries(ROOM_DEFAULT_ITEMS.map(k=>[k,true])),positions:{},...theme,editedAt:homeDecorEditedAt},true);
 // Keep the essentials and ordinary decorations, then add the theme's furniture.
 for(const k of ROOM_DEFAULT_ITEMS)homeDecor[k]=true;
 roomSlotReplace=-1;roomSlotStatus='Estilo aplicado. Puedes deshacerlo o guardarlo.';saveHomeDecor();
}
function renderRoomDesignTools(area,move,make){
 for(let i=0;i<3;i++){
  const name='Diseño '+(i+1)+(roomSlots[i]?' ✓':'');
  const b=make(name,()=>{roomSlotIndex=i;roomSlotReplace=-1;roomSlotStatus='';renderRoomDecorTools();},roomSlotIndex===i);
  b.dataset.roomSlot=String(i);b.setAttribute('aria-pressed',String(i===roomSlotIndex));area.append(b);
 }
 for(const [key,theme] of Object.entries(ROOM_DESIGNS)){
  const b=make(theme.label,()=>applyRoomTheme(key));b.dataset.roomTheme=key;area.append(b);
 }
 const save=make(roomSlotReplace===roomSlotIndex?'Reemplazar':'Guardar actual',storeRoomSlot,false,'Guardar la decoración actual en Diseño '+(roomSlotIndex+1));
 save.id='roomSlotSave';save.disabled=roomSlotsLoading;
 const use=make('Usar diseño',applyRoomSlot,false,'Usar Diseño '+(roomSlotIndex+1));use.id='roomSlotUse';use.disabled=!roomSlots[roomSlotIndex];
 move.hidden=false;move.append(save,use);
 const hint=document.createElement('span');hint.className='room-slot-hint';hint.setAttribute('role','status');
 hint.textContent=roomSlotsLoading?'Cargando…':roomSlotStatus||(roomSlots[roomSlotIndex]?'Guardado':'Espacio libre');move.append(hint);
}

function roomHasItem(key){
 return (guestShelter?guestShelter.look.items:homeDecor)?.[key]===true;
}
function roomLampOn(){return roomHasItem('lamp')&&activeRoomFinish().lampOn&&(!!guestShelter||!isSleeping);}
function getRoomObject(scene,key){return scene?.homeDecorObjects?.find(o=>o.active&&o.getData('furnitureKey')===key);}
function updateRoomUseButtons(){
 const sofa=$('#useRoomSofa'),lamp=$('#useRoomLamp');
 if(sofa){sofa.hidden=!homeInside||!roomHasItem('sofa');sofa.textContent=sceneRef?.sofaRest?'🛋️ Levantarse':'🛋️ Sentarse';}
 if(lamp){lamp.hidden=!homeInside||!!guestShelter||!roomHasItem('lamp');lamp.textContent=isSleeping?'🌙 Lámpara apagada':roomLampOn()?'💡 Apagar lámpara':'💡 Encender lámpara';lamp.disabled=isSleeping;lamp.setAttribute('aria-pressed',String(roomLampOn()));}
}
function toggleRoomLamp(){
 if(!homeInside||guestShelter||decorMode()||!roomHasItem('lamp')||isSleeping)return;
 homeFinish={...homeFinish,lampOn:!homeFinish.lampOn};saveHomeDecor();updateRoomUseButtons();notePetInteraction();
}
function stopRoomSofa(scene=sceneRef){
 if(!scene)return;
 if(scene.dinoPlanMotion?.kind==='sofa')setMapRoute(null);
 if(!scene.sofaRest)return;
 scene.sofaRest=null;
 if(homeInside&&player?.active){player.setY(GROUND_Y-62);player.body?.reset(player.x,GROUND_Y-62);}
 updateRoomUseButtons();
}
function sitOnRoomSofa(scene=sceneRef){
 const sofa=getRoomObject(scene,'sofa');
 if(!sofa||!homeInside||isSleeping||decorMode())return;
 stopDinoBowl(scene);stopDinoWash(scene);clearDinoOffer();stopRainTogether(scene);
 player.setVelocity(0,0);player.setAcceleration(0,0);player.setX(sofa.x);player.setFlipX(false);
 scene.sofaRest={x:sofa.x,y:sofa.y-35,started:scene.time.now};
 player.setY(scene.sofaRest.y);lastActivity='sofa';updateRoomUseButtons();
}
function useRoomSofa(){
 const scene=sceneRef,sofa=getRoomObject(scene,'sofa');
 if(!scene||!player?.active||!homeInside||!sofa||decorMode())return;
 if(isSleeping||scene.bedWalk){toast('☀️ Despierta a '+petName+' para sentarlo en el sofá.');return;}
 if(scene.sofaRest||scene.dinoPlanMotion?.kind==='sofa'){stopRoomSofa(scene);return;}
 stopToChangeRoom();notePetInteraction();clearDinoOffer();setMapRoute(null);
 if(Math.abs(player.x-sofa.x)<16){sitOnRoomSofa(scene);return;}
 scene.dinoPlanMotion={kind:'sofa',until:Date.now()+6500};setMapRoute(sofa.x);
}
function mountRoomLampLighting(scene){
 if(scene.roomLampLighting||!scene.textures)return;
 const t=scene.textures.exists('dm-room-lighting')?scene.textures.get('dm-room-lighting'):scene.textures.createCanvas('dm-room-lighting',360,220);
 scene.roomLampLighting=scene.add.image(1600,285,t.key).setDepth(DINO_FRONT_DEPTH-.20).setVisible(false);
}
function updateRoomLampLighting(scene){
 const node=scene.roomLampLighting;
 if(!homeInside){node?.setVisible(false);scene.roomLightingKey='';return;}
 mountRoomLampLighting(scene);
 const light=scene.roomLampLighting, lamp=getRoomObject(scene,'lamp');
 const on=!!lamp&&roomLampOn(),night=worldSceneLight?.isDay===false;
 const w=scene.scale.width,h=scene.scale.height,z=shelterViewport(w,h),vw=w/z,vh=h/z;
 if(!on&&!night){light?.setVisible(false);scene.roomLightingKey='';return;}
 const signature=[lamp?.x,lamp?.y,w,h,on,night].join(':');
 if(scene.roomLightingKey===signature)return;
 scene.roomLightingKey=signature;
 const c=light.texture.getContext(),W=360,H=220;
 c.clearRect(0,0,W,H);
 const shade=c.createLinearGradient(0,0,W,H);
 shade.addColorStop(0,night?'rgba(26,35,73,.44)':'rgba(0,0,0,0)');shade.addColorStop(1,night?'rgba(22,31,60,.27)':'rgba(0,0,0,0)');
 c.fillStyle=shade;c.fillRect(0,0,W,H);
 if(on){
  c.save();
  c.scale(W/vw,H/vh);
  const x=lamp.x-(ROOM_PICTURE.cx-vw/2),y=lamp.y-14-(ROOM_PICTURE.cy-vh/2);
  if(night){
   c.globalCompositeOperation='destination-out';const hole=c.createRadialGradient(x,y,10,x,y,220);hole.addColorStop(0,'#000');hole.addColorStop(1,'#0000');c.fillStyle=hole;c.fillRect(0,0,vw,vh);c.globalCompositeOperation='source-over';
  }
  const warm=c.createRadialGradient(x,y,6,x,y,208);warm.addColorStop(0,night?'rgba(255,215,129,.45)':'rgba(255,221,155,.22)');warm.addColorStop(.42,night?'rgba(255,199,116,.26)':'rgba(255,222,160,.12)');warm.addColorStop(1,'rgba(255,205,127,0)');
  c.fillStyle=warm;c.fillRect(0,0,vw,vh);c.restore();
 }
 light.texture.refresh();light.setDisplaySize(vw+2,vh+2).setVisible(true);
}

function decorMode(){return homeInside&&!guestShelter&&$('#homeDecorPanel')?.hidden===false;}
function readRoomFinish(raw={}){
 return {wall:Object.hasOwn(ROOM_PAINT,raw?.wall)?raw.wall:'original',floor:Object.hasOwn(ROOM_FLOORS,raw?.floor)?raw.floor:'wood',
 curtain:Object.hasOwn(ROOM_CURTAINS,raw?.curtain)?raw.curtain:'none',length:raw?.length==='short'?'short':'long',open:raw?.open!==false,lampOn:raw?.lampOn!==false};
}
function activeRoomFinish(){return guestShelter?readRoomFinish(guestShelter.look.finish):homeFinish;}
function activeRoomPlacement(key){return (guestShelter?guestShelter.look.positions:homeDecorPositions)?.[key];}
function roomFixedPosition(key,scene=sceneRef){
 const p=activeRoomPlacement(key);
 const out=confineRoomFurniture(key,p?.x,p?.y);
 return {x:out.x,y:visibleRoomFurnitureY(scene,key,out.y)};
}
function roomFixedX(key){return roomFixedPosition(key).x;}
function roomFixedY(key){return roomFixedPosition(key).y;}
function roomPetTargetY(scene){
 const floor=GROUND_Y-62;
 if(scene.sofaRest)return scene.sofaRest.y;
 if(isSleeping)return floor+roomFixedY('bed')-ROOM_CATALOG.bed[4];
 if(scene.bowlSip?.source==='bowl')return floor+roomFixedY('bowl')-ROOM_CATALOG.bowl[4];
 if(scene.litterClean||scene.litterVisit)return floor+roomFixedY('litter')-ROOM_CATALOG.litter[4];
 if(scene.bedWalk||['bowl','sofa','bed'].includes(scene.dinoPlanMotion?.kind))return floor;
 return centeredRoomPetY(scene);
}
function roomVisibleFloorCenter(scene){
 const h=scene.scale.height,z=shelterViewport(scene.scale.width,h);
 const bottom=ROOM_PICTURE.cy+h/(2*z);
 return (ROOM_FLOOR_Y+bottom)*.5;
}
function centeredRoomPetY(scene){
 // Calculate the sole, not the sprite center: every growth stage has different scale.
 const scale=Math.abs(player?.scaleY||1);
 const contact=(132-(player?.displayOriginY??72))*scale;
 return roomVisibleFloorCenter(scene)-contact;
}
function placeDinoAtRoomCenter(scene=sceneRef){
 if(!homeInside||isSleeping||!player?.active||!scene)return;
 const x=ROOM_PICTURE.cx,y=centeredRoomPetY(scene);
 player.setPosition(x,y);player.body?.reset(x,y);player.body?.setAllowGravity(false);
 player.setVelocity(0,0);player.setAcceleration(0,0);player.setFlipX(false);
}
function decorSnapshot(){return {items:{...homeDecor},positions:JSON.parse(JSON.stringify(homeDecorPositions)),finish:{...homeFinish},colors:{...furnitureColors},editedAt:homeDecorEditedAt};}
function rememberDecorUndo(){homeDecorHistory.push(decorSnapshot());if(homeDecorHistory.length>20)homeDecorHistory.shift();}
function restoreRoomDecor(value,replace=!!value?.items&&!!value?.positions){
 if(!value||typeof value!=='object')return;
 if(replace){homeDecor=Object.fromEntries(ROOM_DEFAULT_ITEMS.map(k=>[k,true]));homeDecorPositions={};}
 const items=value.items||value,positions=value.positions||{};
 for(const [key,item] of Object.entries(ROOM_CATALOG)){
  if(typeof items[key]==='boolean'&&item[5]!=='fixed')homeDecor[key]=items[key];
  const p=positions[key];if(p){
   const rawX=Number(p.x),x=rawX>12000?rawX-12050:rawX;
   homeDecorPositions[key]={...confineRoomFurniture(key,x,Number(p.y)),flip:p.flip===true};
  }
 }
 furnitureColors=Object.fromEntries(Object.keys(ROOM_CATALOG).filter(key=>validFurnitureColor(value.colors?.[key])!=='original').map(key=>[key,value.colors[key]]));
 homeFinish=readRoomFinish(value.finish);homeDecorEditedAt=Math.max(0,Number(value.editedAt)||0);
}
function loadHomeDecor(){
 if(capuSyncActive)return;
 try{restoreRoomDecor(JSON.parse(localStorage.getItem('dinomundo-home-decor-v1')||'null'));}catch(_){}
 if(telegramCloud()?.getItem)cloudGet('dinomundo-home-decor-v1',(err,raw)=>{
  if(err||!raw)return;
  try{const cloud=JSON.parse(raw);if((Number(cloud.editedAt)||0)<homeDecorEditedAt)return;
   restoreRoomDecor(cloud);localStorage.setItem('dinomundo-home-decor-v1',JSON.stringify(decorSnapshot()));
   refreshSceneShelter();sceneRef?.renderHomeDecor();updateHomeDecorUI();
  }catch(_){}
 });
}
function saveHomeDecor(){
 homeDecorEditedAt=Date.now();
 const value=JSON.stringify(decorSnapshot());
 if(capuSyncActive){
  capuSyncPart('decor',JSON.parse(value));refreshSceneShelter();sceneRef?.renderHomeDecor();updateHomeDecorUI();return;
 }
 try{localStorage.setItem('dinomundo-home-decor-v1',value);}catch(_){}
 if(telegramCloud()?.setItem)cloudSet('dinomundo-home-decor-v1',value);
 refreshSceneShelter();sceneRef?.renderHomeDecor();updateHomeDecorUI();
}
function updateHomeDecorUI(){
 updateHomeCareUI();updateRoomUseButtons();
 const panel=$('#homeDecorPanel'),toggle=$('#homeDecorToggle'),choice=$('#chooseShelter');
 if(panel&&!homeInside&&!panel.hidden)closeRoomDecor();
 if(toggle)toggle.hidden=!homeInside||!!guestShelter;
 if(choice)choice.hidden=!!guestShelter;
 if(decorMode())renderRoomDecorTools();
}
function openRoomDecor(){
 if(!homeInside||guestShelter)return;
 if(isSleeping){toast('☀️ Despierta a '+petName+' antes de mover los muebles.');return;}
 cancelDinoBedWalk(sceneRef);stopToChangeRoom();setMapRoute(null);player?.setVelocity(0,0);
 $('#homeDecorPanel').hidden=false;$('#game').classList.add('decor-editing');
 $('#gameControls').scrollTop=0;roomDecorTab='furniture';roomSelection='bed';roomColorPicker=false;roomSlotReplace=-1;roomSlotStatus='';renderRoomDecorTools();sceneRef?.renderHomeDecor();syncTelegramBackButton();
}
function closeRoomDecor(){
 const p=$('#homeDecorPanel');if(!p||p.hidden)return;
 p.hidden=true;$('#game').classList.remove('decor-editing');
 sceneRef?.renderHomeDecor();syncTelegramBackButton();
}
function setRoomSelection(key){
 if(!decorMode()||!ROOM_CATALOG[key])return;
 if(roomSelection!==key)roomColorPicker=false;
 roomSelection=key;renderRoomDecorTools();$('#roomDecorMove').scrollLeft=0;
 for(const o of sceneRef?.homeDecorObjects||[])o.getData('roomOutline')?.setVisible(o.getData('furnitureKey')===key);
}
function decorateRoom(action,key){
 if(!decorMode())return;
 if(action==='color'){if(!ROOM_CATALOG[roomSelection]||roomItemColor(roomSelection)===key)return;rememberDecorUndo();if(key==='original')delete furnitureColors[roomSelection];else furnitureColors[roomSelection]=validFurnitureColor(key);saveHomeDecor();return;}
 const item=ROOM_CATALOG[key],p=homeDecorPositions[key]||{x:item?.[3],y:item?.[4],flip:false};
 if(action==='undo'){const last=homeDecorHistory.pop();if(last){restoreRoomDecor(last,true);roomSlotStatus='Cambio deshecho.';saveHomeDecor();}return;}
 if(action==='wall'||action==='floor'||action==='curtain'||action==='length'||action==='open'){
  rememberDecorUndo();homeFinish=readRoomFinish({...homeFinish,[action]:action==='open'?!homeFinish.open:key});saveHomeDecor();return;
 }
 if(!item)return;
 if(action==='place'&&homeDecor[key]!==true){rememberDecorUndo();homeDecor[key]=true;roomSelection=key;roomColorPicker=false;saveHomeDecor();$('#roomDecorMove').scrollLeft=0;return;}
 if(action==='place'){setRoomSelection(key);return;}
 rememberDecorUndo();
 if(action==='hide'&&item[5]!=='fixed'){homeDecor[key]=false;roomColorPicker=false;}
 if(action==='flip')homeDecorPositions[key]={...confineRoomFurniture(key,p.x,p.y),flip:!p.flip};
 const shift={left:[-24,0],right:[24,0],up:[0,-18],down:[0,18]}[action];
 if(shift)homeDecorPositions[key]={...confineRoomFurniture(key,p.x+shift[0],p.y+shift[1]),flip:p.flip===true};
 saveHomeDecor();
}
function renderRoomDecorTools(){
 const area=$('#roomDecorChoices'),move=$('#roomDecorMove');if(!area||!move)return;
 const preserve=area.scrollLeft,make=(label,fn,selected=false,title='')=>{
  const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=fn;
  if(selected)b.classList.add('selected');if(title)b.setAttribute('aria-label',title);return b;
 };
 $('#roomDecorUndo').disabled=!homeDecorHistory.length;
 for(const b of document.querySelectorAll('[data-room-decor-tab]'))b.setAttribute('aria-selected',String(b.dataset.roomDecorTab===roomDecorTab));
 area.replaceChildren();move.replaceChildren();move.hidden=roomDecorTab!=='furniture';
 if(roomDecorTab==='designs'){renderRoomDesignTools(area,move,make);
 }else if(roomDecorTab==='furniture'){
  if(roomColorPicker){
   for(const [value,[label,tone]] of Object.entries(FURNITURE_COLORS)){
    const swatch=make(label,()=>decorateRoom('color',value),roomItemColor(roomSelection)===value);
    swatch.dataset.furnitureColor=value;swatch.setAttribute('aria-pressed',String(roomItemColor(roomSelection)===value));
    if(tone!==null)swatch.style.setProperty('--swatch','#'+tone.toString(16).padStart(6,'0'));
    area.append(swatch);
   }
  }else for(const [key,item] of Object.entries(ROOM_CATALOG)){
   const active=item[5]==='fixed'||!!homeDecor[key];
   const b=make(item[0]+(active?'':' ＋'),()=>decorateRoom('place',key),roomSelection===key,active?item[0]:'Colocar '+item[0]);b.dataset.roomItem=key;area.append(b);
  }
  const item=ROOM_CATALOG[roomSelection],fixed=item?.[5]==='fixed';
  const actions=[['left','←','Mover a la izquierda'],['right','→','Mover a la derecha'],['up','↑','Subir'],['down','↓','Bajar'],['flip','↔','Girar el mueble']];
  const name=document.createElement('strong');name.textContent=item[0];name.className='room-selected-name';move.append(name);
  if(!fixed&&homeDecor[roomSelection]){
   const remove=make('Quitar',()=>decorateRoom('hide',roomSelection),false,'Quitar '+item[0].replace(/^\S+ /,''));
   remove.id='roomItemRemove';move.append(remove);
  }else if(!fixed){
   const place=make('Colocar',()=>decorateRoom('place',roomSelection));place.id='roomItemPlace';move.append(place);
  }
  const colorButton=make(roomColorPicker?'🎨 Volver a muebles':'🎨 Color',()=>{roomColorPicker=!roomColorPicker;area.scrollLeft=0;renderRoomDecorTools();},roomColorPicker,'Color de '+item[0]);colorButton.id='roomItemColor';
  colorButton.disabled=!fixed&&!homeDecor[roomSelection];colorButton.setAttribute('aria-expanded',String(roomColorPicker));move.append(colorButton);
  for(const [kind,label,title] of actions){const b=make(label,()=>decorateRoom(kind,roomSelection),false,title);b.dataset.roomAction=kind;b.disabled=!fixed&&!homeDecor[roomSelection];move.append(b);}
 }else{
  if(roomDecorTab==='curtain'&&!rainHasWindow(shelterAppearance.type)){
   const note=document.createElement('span');note.textContent='Este refugio no tiene ventanas para poner cortinas.';area.append(note);return;
  }
  const catalog=roomDecorTab==='wall'?ROOM_PAINT:roomDecorTab==='floor'?ROOM_FLOORS:ROOM_CURTAINS;
  for(const [key,item] of Object.entries(catalog)){
   const b=make(item[0],()=>decorateRoom(roomDecorTab,key),homeFinish[roomDecorTab]===key);b.dataset.roomFinish=key;if(item[1])b.style.setProperty('--swatch',item[1]);area.append(b);
  }
  if(roomDecorTab==='curtain'&&homeFinish.curtain!=='none'){
   area.append(make(homeFinish.length==='short'?'Alargar':'Acortar',()=>decorateRoom('length',homeFinish.length==='short'?'long':'short')),make(homeFinish.open?'Cerrar cortinas':'Abrir cortinas',()=>decorateRoom('open')));
  }
 }
 area.scrollLeft=preserve;
}
const DINO_THERMAL_RELIEF_MS=7*60000;
function normalizeThermal(raw){
 const limit=(v,min,max)=>Number.isFinite(v)?Math.max(min,Math.min(max,v)):0;
 return {wet:limit(raw?.wet,0,1),load:limit(raw?.load,-1,1),reliefUntil:limit(raw?.reliefUntil,0,Date.now()+DINO_THERMAL_RELIEF_MS),feeling:['cold','hot'].includes(raw?.feeling)?raw.feeling:'comfortable'};
}
function advanceDinoThermal(body,weather,seconds,{indoors=false,covered=false,water=false,ageStage=null,now=Date.now()}={}){
 const elapsed=Math.max(0,Math.min(3,Number(seconds)||0));
 const temperature=weather?.temperature_2m;
 const known=indoors||Number.isFinite(temperature);
 const rain=!indoors&&!covered&&(weather?.precipitation??0)>0;
 body.wet=Math.max(0,Math.min(1,body.wet+elapsed*(water?.065:rain?.025:indoors?-.016:covered?-.012:-.006)));
 if(!known)return {feeling:'unknown',wet:body.wet};
 const wind=indoors?0:(weather?.wind_speed_10m??0);
 const felt=indoors?21:temperature-Math.min(7,wind*.15)*(temperature<22?1:.25)-body.wet*(temperature<23?5:1);
 const sensitive=ageStage==='Bebé'||ageStage==='Anciano',coldAt=sensitive?15.5:14,hotAt=sensitive?28:29;
 const rawTarget=felt<coldAt?-Math.min(1,(coldAt-felt)/8):felt>hotAt?Math.min(1,(felt-hotAt)/7):0;
 const relieved=Number(body.reliefUntil)>now;
 const target=relieved?rawTarget*.15:rawTarget;
 const easing=indoors?.038:Math.abs(target)<Math.abs(body.load)?.012:.00155;
 body.load+=(1-Math.exp(-elapsed*easing))*(target-body.load);
 let label='comfortable';
 if(body.load<-(body.feeling==='cold'?.24:.42))label='cold';
 else if(body.load>(body.feeling==='hot'?.24:.42))label='hot';
 body.feeling=label;
 return {feeling:label,wet:body.wet};
}
let petThermal=normalizeThermal(null),lastThermalStatus='unknown',lastThermalSentAt=0,lastThermalSig='',thermalSending=false,careSnapshotQueued=false,careQuietUntil=Date.now()+14000;
let seenSocialEffects=[],appliedGameMeals=[];
function dinoConversationMemory(now=Date.now()){
 const today=careCalendarDay(now),memory=readCareMemory(careMemory,today,now);
 return {offset:-new Date(now).getTimezoneOffset(),favorite:memory.habitChoice,
  latest:memory.moment?{kind:memory.moment.kind,day:careCalendarDay(memory.moment.at)}:null,
  rows:dinoAlbumRows(memory,today,{neighborDetail:false,showPlaces:false}).filter(([date])=>date>=today-6).slice(0,3).map(([date,event])=>[date,event.slice(0,6).map(x=>x.id)])};
}
function reportPetSnapshot(force=false){
 if(!onlineRegistered||!capuOnlineAccount())return;
 if(thermalSending){if(force)careSnapshotQueued=true;return;}
 const now=Date.now(),feeling=lastThermalStatus,conditions=getDinoNeeds(now),memory=dinoConversationMemory(now),sig=[feeling,homeInside,petThermal.wet>=.32,isSleeping,petLife.sick,petLife.treated,conditions.join(','),JSON.stringify(memory)].join(':');
 if(!force&&now-lastThermalSentAt<(sig===lastThermalSig?120000:0))return;
 const payload={observedAt:now,notifyAfter:careQuietUntil,feeling,conditions,memory,indoors:homeInside,wet:petThermal.wet>=.32,sleeping:isSleeping,sick:petLife.sick,treated:petLife.treated,meter:Object.fromEntries(Object.entries(meters).map(([k,v])=>[k,Math.round(v)]))};
 thermalSending=true;lastThermalSentAt=now;lastThermalSig=sig;
 fetch('/api/pet/snapshot',{method:'POST',headers:apiHeaders(),body:JSON.stringify(payload),keepalive:true})
  .then(r=>{if(!r.ok)lastThermalSentAt=Date.now()-105000;}).catch(()=>{lastThermalSentAt=Date.now()-105000;}).finally(()=>{thermalSending=false;if(careSnapshotQueued){careSnapshotQueued=false;reportPetSnapshot(true);}});
}
function updateThermalStatus(seconds,water,forceReport=false){
 const covered=!homeInside&&!plotReturn&&Math.abs((player?.x??-1)-GARDEN_COVER_X)<=29;
 const prev=lastThermalStatus,next=advanceDinoThermal(petThermal,localWeather,seconds,{indoors:homeInside,covered,water,ageStage:ageInfo().stage}).feeling;
 lastThermalStatus=next;
 if(next!==prev&&['cold','hot'].includes(next)&&!isSleeping){
  showPetThought(next==='cold'?'🥶':'🥵');

 }
 reportPetSnapshot(forceReport);
}

const HOME_DOOR_X=1600,HOME_DOOR_REACH=92;
const ROOM_LIMITS={left:1270,right:1930,top:130,bottom:440};
function visibleRoomFurnitureY(scene,key,y){
 const item=ROOM_CATALOG[key];
 if(!item)return y;
 const height=scene?.scale?.height,width=scene?.scale?.width;
 if(!height||!width)return y;
 // At extremely wide aspect ratios keep the lower half of every item in view.
 const bottom=ROOM_PICTURE.cy+height/(2*shelterViewport(width,height));
 const lowerEdge=key==='lamp'?58:key==='plant'?55:Math.min(33,item[2]*.38);
 return Math.min(y,Math.floor(bottom-lowerEdge-7));
}
function nearHomeDoor(x){return Number.isFinite(x)&&Math.abs(x-HOME_DOOR_X)<=HOME_DOOR_REACH;}
function homeButtonMode(inside,x){return inside?'exit':nearHomeDoor(x)?'enter':'return';}
function confineRoomFurniture(key,x,y){
 const item=ROOM_CATALOG[key]||[null,100,100,1600,390,'floor'],halfW=item[1]/2,halfH=item[2]/2;
 const minY=item[5]==='wall'?ROOM_LIMITS.top+halfH+8:item[5]==='fixed'?355:Math.max(ROOM_LIMITS.top+halfH+8,302);
 const maxY=item[5]==='wall'?ROOM_LIMITS.bottom-18:461;
 const allowedY=Math.max(minY,Math.min(maxY,Number.isFinite(y)?y:item[4]));
 return {x:Math.round(Math.min(ROOM_LIMITS.right-halfW-7,Math.max(ROOM_LIMITS.left+halfW+7,Number.isFinite(x)?x:item[3]))),y:Math.round(allowedY)};
}
const ROOM_PICTURE={width:660,height:310,cx:1600,cy:285};
const ROOM_FLOOR_Y=391;
function shelterViewport(width,height){
 // Artwork, characters and furniture retain the same proportions and coords.
 return Math.max(.035,Math.min(width/ROOM_PICTURE.width,height/ROOM_PICTURE.height));
}
function syncDinoCanvasSize(scene=sceneRef){
 const stage=$('#scene');if(!scene?.scale||!stage||!gameStarted)return;
 const w=stage.clientWidth,h=stage.clientHeight;
 if(w>100&&h>65&&(scene.scale.width!==w||scene.scale.height!==h))scene.scale.resize(w,h);
}
function fitShelterCamera(scene=sceneRef){
 const c=scene?.cameras?.main;if(!c||!scene.scale)return;
 syncDinoCanvasSize(scene);
 const w=scene.scale.width,h=scene.scale.height;
 scene.shelterCameraSize=w+'x'+h;
 c.stopFollow();c.setDeadzone(0,0);
 // No bounds can pull the very short viewport away from this center.
 c.removeBounds?.();
 const z=shelterViewport(w,h),vw=w/z,vh=h/z,top=ROOM_PICTURE.cy-vh/2,bottom=ROOM_PICTURE.cy+vh/2,origin=scene.homeInterior?.y??ROOM_PICTURE.cy;
 c.setZoom(z);c.centerOn(ROOM_PICTURE.cx,ROOM_PICTURE.cy);
 // Cover harmless ratio differences without stretching hitboxes or Dino.
 scene.roomWall?.setPosition(0,top-origin-2).setDisplaySize(vw+4,ROOM_FLOOR_Y-top+3);
 scene.roomFloor?.setPosition(0,ROOM_FLOOR_Y-origin).setDisplaySize(vw+4,bottom-ROOM_FLOOR_Y+2);
 for(const o of scene.homeDecorObjects||[]){
  const key=o.getData('furnitureKey'), stored=activeRoomPlacement(key);
  if(ROOM_CATALOG[key])o.y=visibleRoomFurnitureY(scene,key,confineRoomFurniture(key,stored?.x,stored?.y).y);
 }
 for(const key of ['bed','bowl','litter'])if(scene.fixedRoomItems?.[key]){
  const stored=activeRoomPlacement(key);scene.placeFixedRoomItem(key,confineRoomFurniture(key,stored?.x,stored?.y),stored?.flip===true);
 }
 if(scene.bedtimeShade){
  scene.bedtimeShade.clear();
  scene.bedtimeShade.fillGradientStyle(0x1d254e,0x1b2445,0x182548,0x593a49,.75,.49,.70,.38);
  scene.bedtimeShade.fillRect(ROOM_PICTURE.cx-vw/2-2,top-2,vw+4,bottom-top+4);
 }
}
function syncGameSky(scene){
 const sky=scene.skyBackdrop,cam=scene.cameras.main;if(!sky||!cam||cam.width<2||cam.height<2)return;
 sky.setVisible(!homeInside);
 const w=cam.width,h=cam.height,z=cam.zoom||1;
 if(sky.displayWidth!==w/z+2||sky.displayHeight!==h/z+2)sky.setPosition(w*.5,h*.5).setDisplaySize(w/z+2,h/z+2);
 const day=worldSceneLight?.isDay!==false,cloudy=Number(localWeather?.cloud_cover??0)>65,rainy=dinoRainNow(localWeather);
 const palette=day?(rainy?'rain':cloudy?'cloud':'day'):'night';
 if(scene.skyPalette===palette)return;
 scene.skyPalette=palette;
 const [top,bottom]=({night:['#101b39','#35415e'],rain:['#637b8b','#a2adb2'],cloud:['#91aebc','#d2dfe0'],day:['#6596a5','#e9e5bc']})[palette];
 const canvas=scene.skyTile,ctx=canvas.getContext(),gradient=ctx.createLinearGradient(0,0,0,256);
 gradient.addColorStop(0,top);gradient.addColorStop(1,bottom);ctx.fillStyle=gradient;ctx.fillRect(0,0,4,256);canvas.refresh();
}
function outdoorCameraZoom(width){return Math.max(.38,Math.min(1,width/760));}

function outdoorCameraCenterY(height,zoom){return GROUND_Y-(height/zoom)*.17-21/zoom;}
function followDinoOutdoors(scene=sceneRef){
 const c=scene?.cameras?.main;if(!c||!player)return;
 syncDinoCanvasSize(scene);
 scene.shelterCameraSize=null;scene.outdoorCameraSize=scene.scale.width+'x'+scene.scale.height;
 const zoom=outdoorCameraZoom(scene.scale.width);
 c.setZoom(zoom);roadLimitBounds(scene);
 // Keep the lane in the same part of the window while Dino jumps or lands.
 // startFollow recenters once, so apply the vertical framing afterwards.
 c.setDeadzone(0,0);c.startFollow(player,true,.2,0);
 c.centerOn(player.x,outdoorLaneCameraCenter(scene,zoom));
}
function syncShelterControls(inside){
 const quick=$('#actionQuick'),refuge=$('#refugeActions'),skate=$('#skate'),map=$('#map'),home=$('#home');
 if(!quick||!refuge||!skate||!map||!home)return;
 const target=inside?refuge:quick;
 if(skate.parentElement!==target||map.parentElement!==target){
  if(inside)refuge.append(skate,map);
  else{quick.insertBefore(skate,home);quick.insertBefore(map,home);}
 }
 const toolbar=$('#actionToolbar'),layout=inside?'room':'outdoors';
 if(toolbar&&toolbar.dataset.layout!==layout){
  toolbar.dataset.layout=layout;
  toggleMobileActions();
  const drawer=$('#actionDrawer');if(drawer)drawer.scrollTop=0;
  const controls=$('#gameControls');if(controls)controls.scrollTop=0;
 }
}
function updateShelterButton(x=player?.x){
 const b=$('#home');if(!b)return;
 syncShelterControls(homeInside);
 const brand=$('#gameBrand');
 const caption=homeInside?dinoShelterCaption():activeConnectedLand()?'🌿 Tierra de '+activeConnectedLand().name:liveRoom===WORLD_LIVE_REQUEST&&hasPublicWorld?'🌍 '+activePublicWorldName():'CapuRex';
 if(brand&&brand.textContent!==caption)brand.textContent=caption;
 b.hidden=!!plotReturn;
 const parcel=sceneRef?.parcelView?.land;
 const mode=homeInside?'exit':parcel?'parcel':canEnterGuestShelter()?'guest':homeButtonMode(false,x);
 const label=mode==='exit'?'🚪 Salir':mode==='parcel'?(parcel.canEnter?'🚪 Entrar a su refugio':parcel.canKnock?'🔽 Tocar puerta':'🏡 Refugio de '+parcel.name):mode==='guest'?(activeConnectedLand()&&!nearHomeDoor(x)?'🏡 Ir a su refugio':'🚪 Entrar a su refugio'):mode==='enter'?'🚪 Entrar':activeMapZone(0,true,effectiveShelter().type);
 if(b.textContent!==label)b.textContent=label;
 if(b.dataset.homeMode!==mode){b.dataset.homeMode=mode;b.classList.toggle('home-active',homeInside);}
}
function stopToChangeRoom(){
 dismissDinoScout();closeDinoWish();closeRoadChallenge(false);
 if(neighborhood)stopStreetBall(neighborhood);
 stopRoomSofa();
 stopGardenNook();stopMudTrail();stopPteroTrail();stopLakeHerdWatch();stopDinoThermalProp();
 stopHillRace();closeCaveMemory(false);stopLakeStone();stopFireflyWatch();stopDinoMealVisual();stopDinoBowl();stopLitterCleaning();stopDinoWash();cancelNeighborGame();stopDinoReunion();stopRainTogether();clearDinoOffer();closeDinoPlanPanel();
 touchDirection=0;resetEdgeSteering();autoWalkDirection=0;autoWalkUntil=0;specialAnim='';specialAnimUntil=0;
 if(sceneRef){sceneRef.litterVisit?.remove(false);sceneRef.litterVisit=null;sceneRef.careBeatUntil=0;sceneRef.petComfortAt=null;sceneRef.petTouch=null;sceneRef.jumpBufferedUntil=-Infinity;}
}
function placeAtHomeDoor(){
 if(!player?.active||!sceneRef)return;
 if(neighborhood)leaveNeighborhood();
 stopToChangeRoom();setMapRoute(null);removeScooter();
 player.setPosition(HOME_DOOR_X,OUTDOOR_SPAWN_Y);player.body?.reset(HOME_DOOR_X,OUTDOOR_SPAWN_Y);
 player.body?.setAllowGravity(true);player.setVelocity(0,0);player.setAcceleration(0,0);
 player.setBounce(0);player.setDragX(1050);
 savedWorldX=HOME_DOOR_X;homeReturnX=HOME_DOOR_X;markDinoPlacement();sceneRef.sendHomeAnchor=true;
 followDinoOutdoors();updateShelterButton(HOME_DOOR_X);
}
function visitHomeDoor(){
 if(!player?.active||!sceneRef||homeInside)return;
 placeAtHomeDoor();toast('🏡 Estás delante de tu refugio. Pulsa Entrar o toca la puerta.');saveProgress();
}
function enterHome(){
 if(!player?.active||!sceneRef||plotReturn||sceneRef.parcelView||homeInside||!nearHomeDoor(player.x))return;
 if(canEnterGuestShelter()){enterGuestShelter();return;}
 stopToChangeRoom();setMapRoute(null);removeScooter();homeReturnX=HOME_DOOR_X;
 homeInside=true;insideWorldX=ROOM_PICTURE.cx;markDinoPlacement();$('#game')?.classList.add('home-mode');
 isSleeping=false;player.setBounce(0);placeDinoAtRoomCenter();
 sceneRef.homeExterior?.setVisible(false);sceneRef.homeInterior?.setVisible(true);
 sceneRef.homeDoorHit?.disableInteractive();sceneRef.renderHomeDecor?.();
 updateShelterButton(HOME_DOOR_X);$('#rest').textContent='🌙 Dormir';updateHomeDecorUI();fitShelterCamera();placeDinoAtRoomCenter();
 noteFirstWalk(FIRST_WALK_HOME);toast('🏡 Has entrado en tu refugio.');saveProgress();
}
function leaveHome(){
 if(!player?.active||!sceneRef||!homeInside)return;
 closeDinoWish();
 closeRoomDecor();stopRoomSofa();
 if(guestShelter){const name=guestShelter.name;leaveGuestShelter();updateDinoMeetStatus('📍 Fuera del refugio de '+name);return;}
 shelterPeers.clear();
 cancelDinoBedWalk(sceneRef);
 if(isSleeping)wakeUp();
 homeInside=false;$('#game')?.classList.remove('home-mode');sceneRef.homeExterior?.setVisible(true);sceneRef.homeInterior?.setVisible(false);
 sceneRef.homeDoorHit?.setInteractive({useHandCursor:true});sceneRef.renderHomeDecor?.();
 placeAtHomeDoor();updateHomeDecorUI();toast('🌿 Estás delante de tu refugio.');saveProgress();
}
function useHomeButton(){
 if(!player?.active||!sceneRef||plotReturn)return;
 const parcel=sceneRef.parcelView?.land;
 if(parcel&&!homeInside){
  if(Math.abs(player.x-HOME_DOOR_X)>115){travelToDinoSpot({key:'land-door',x:parcel.x,reach:19,landKey:parcel.key,landSide:roadSide(parcel.x)},'el refugio de '+parcel.name);return;}
  if(parcel.canEnter||parcel.canKnock)useStreetDoor(parcel,neighborhood);
  else toast('Este refugio no está abierto ahora.');
  return;
 }
 if(!homeInside&&canEnterGuestShelter()){if(activeConnectedLand()&&!nearHomeDoor(player.x)){setMapRoute(HOME_DOOR_X);toast('🏡 Rumbo al refugio de '+activeConnectedLand().name+'.');}else enterGuestShelter();return;}
 const action=homeButtonMode(homeInside,player.x);
 if(action==='exit')leaveHome();else if(action==='enter')enterHome();else visitHomeDoor();
}

loadHomeDecor();
let onlineDaily=null,onlineDailyLoading=null,lastDailyZone=null,lastDailyZoneAt=0;
function initDailyQuest(){const day=new Date().toISOString().slice(0,10),tasks=[{kind:'apples',title:'Recoge 5 manzanas',target:5},{kind:'greet',title:'Saluda a 2 dinosaurios',target:2},{kind:'explore',title:'Descubre 3 regiones',target:3}];try{const old=JSON.parse(localStorage.getItem('dinomundo-daily-v1')||'null');if(old&&old.day===day){dailyQuest=old;return;}}catch(_){}const task=tasks[Math.floor(Date.now()/86400000)%tasks.length];dailyQuest={day:day,kind:task.kind,title:task.title,target:task.target,progress:0,claimed:false,visited:[]};saveDaily();}
function saveDaily(){if(dailyQuest)localStorage.setItem('dinomundo-daily-v1',JSON.stringify(dailyQuest));}
function renderTreeMission(){
 const row=$('#dinoTreeMission'),button=$('#openDailyMissions'),go=$('#goTreeMission');
 if(!row||!button||!go)return;
 const complete=!!careMemory.homeTreeAt,blocked=!!plotReturn;
 const state=String(complete);
 if(row.dataset.complete!==state||button.dataset.treePending===undefined){
  row.dataset.complete=state;button.dataset.treePending=String(!complete);
  button.setAttribute('aria-label',complete?'Misiones diarias':'Misiones diarias: plantar vuestro primer árbol');
  $('#dinoTreeMissionTitle').textContent=complete?'✅ Árbol plantado':'🌱 Planta vuestro primer árbol';
  go.hidden=complete;
 }
 go.disabled=blocked;
 const detail=complete?'Ya crece junto a vuestro refugio.':blocked?'Vuelve a tu Tierra para plantarlo.':'Ve al jardín y toca la tierra. Solo una vez.';
 const text=$('#dinoTreeMissionText');if(text.textContent!==detail)text.textContent=detail;
}
function openDailyMissions(){
 const panel=$('#dinoMissionsPanel');if(!panel)return;
 closeNeedsPanel();closeFestivalPanel();closeDinoPlanPanel();
 updateDaily();panel.hidden=false;renderPostcardMissions();renderRoadChallengeMissions();panel.querySelector('.dino-detail-card')?.scrollTo(0,0);
 $('#closeDailyMissions')?.focus({preventScroll:true});syncTelegramBackButton();
}
function closeDailyMissions(){
 const panel=$('#dinoMissionsPanel');if(!panel||panel.hidden)return;
 const restore=panel.contains(document.activeElement);
 panel.hidden=true;if(restore)$('#openDailyMissions')?.focus({preventScroll:true});
 syncTelegramBackButton();
}
function goToTreeMission(){
 if(!sceneRef||!player?.active||careMemory.homeTreeAt||plotReturn)return;
 closeDailyMissions();
 if(!homeInside&&Math.abs(player.x-HOME_TREE_X)<=112){toast('🌱 Toca la tierra junto al refugio para plantar el árbol.');return;}
 travelToDinoSpot({key:'home-tree',x:HOME_TREE_X,reach:35},'el jardín del refugio');
}
function postcardDay(now=Date.now()){return Math.floor(now/CARE_DAY_MS);}
function postcardRoutes(day){
 const ix=n=>((day%n)+n)%n;
 return [['aguas','altura','antiguo','fuego'][ix(4)],['oeste','este'][ix(2)]];
}
function readPostcardCollection(raw,history,today=postcardDay()){
 const result={};
 function save(key,at){
  if(typeof key!=='string'||!Object.hasOwn(DINO_POSTCARD_NOTES,key)||!Number.isSafeInteger(at)||at<10957||at>today)return;
  result[key]=Math.min(result[key]??at,at);
 }
 for(const key of Object.keys(DINO_POSTCARD_NOTES))if(Object.hasOwn(raw??{},key))save(key,raw[key]);
 for(const [day,id,mask] of readPostcardAlbum(history,today))
  DINO_POSTCARD_ROUTES[id].stops.forEach((key,i)=>{if(mask&(1<<i))save(key,day);});
 return result;
}
const DINO_CARD_GROUPS=Object.freeze({
 valley:'El valle',west:'Camino del oeste',east:'Camino del este'
});
let dinoCardFilter='all';
function postcardCardArea(key){return key.startsWith('road-left-')?'west':key.startsWith('road-right-')?'east':'valley';}
function canTakePostcard(key){return Object.hasOwn(DINO_POSTCARD_NOTES,key)&&postcardHere(postcardTarget(key));}
function availableAlbumPostcard(){
 if(!sceneRef||!player?.active||homeInside||isSleeping||hiddenAt||plotReturn||liveMeetVisit||guestShelter||sceneRef.parcelView)return null;
 const x=logicalRoadX(player.x,sceneRef);
 return Object.keys(DINO_POSTCARD_NOTES).map(key=>({key,place:postcardTarget(key)}))
  .filter(c=>!careMemory.postcardCollection?.[c.key]&&postcardHere(c.place))
  .sort((a,b)=>Math.abs(a.place.x-x)-Math.abs(b.place.x-x))[0]??null;
}
function captureAlbumPostcard(key){
 if(!canTakePostcard(key))return false;
 const daily=currentPostcardStops().find(item=>item.key===key&&item.here&&!item.done);
 if(daily)return capturePostcard(daily.id,key);
 if(careMemory.postcardCollection?.[key])return false;
 const today=postcardDay();
 careMemory={...careMemory,postcardCollection:{...readPostcardCollection(careMemory.postcardCollection,careMemory.postcardAlbum,today),[key]:today}};
 notePetInteraction();showPetThought('📸');saveProgress();renderPostcardGallery();syncPostcardShortcut();
 toast('📸 Postal guardada: '+DINO_POSTCARD_NOTES[key]+'.');return true;
}
function postcardArtType(key){
 if(['lake','river','shared-plaza','road-right-water'].includes(key))return 'water';
 if(['lookout','lava','canyon'].includes(key))return 'lava';
 if(key==='caves')return 'crystal';
 if(key.startsWith('road-right-'))return 'east';
 if(key.startsWith('road-left-'))return 'west';
 return 'forest';
}
function updateDinoCardFilter(filter){
 if(filter!=='all'&&filter!=='missing')return;
 dinoCardFilter=filter;
 for(const btn of $('#dinoCardFilters')?.querySelectorAll('button[data-postcard-filter]')??[])
  btn.setAttribute('aria-pressed',String(btn.dataset.postcardFilter===filter));
 renderPostcardGallery();
}
function renderPostcardGallery(){
 const panel=$('#dinoPostcardGallery'),host=$('#dinoPostcardGrid'),counter=$('#dinoPostcardCounter');
 if(!panel?.open||!host||$('#needsPanel')?.hidden!==false)return;
 const cards=readPostcardCollection(careMemory.postcardCollection,careMemory.postcardAlbum);
 const keys=Object.keys(DINO_POSTCARD_NOTES),n=Object.keys(cards).length;
 const text=n+'/'+keys.length+' postales';
 if(counter.textContent!==text)counter.textContent=text;
 const active=!isSleeping&&!plotReturn&&!guestShelter&&!liveMeetVisit&&!!player?.active;
 const daily=new Set(currentPostcardStops().filter(s=>!s.done).map(s=>s.key));
 const near=keys.filter(k=>active&&(!cards[k]||daily.has(k))&&canTakePostcard(k));
 const sig=JSON.stringify([cards,dinoCardFilter,active,near,daily.size]);
 if(host.dataset.signature===sig)return;host.dataset.signature=sig;
 const focus=host.contains(document.activeElement)?document.activeElement.dataset.galleryCard:null;
 const content=document.createDocumentFragment(),when=new Intl.DateTimeFormat('es',{dateStyle:'medium',timeZone:'UTC'});
 const visible=keys.filter(key=>dinoCardFilter==='all'||!cards[key]);
 for(const [area,name] of Object.entries(DINO_CARD_GROUPS)){
  const here=visible.filter(k=>postcardCardArea(k)===area);if(!here.length)continue;
  const section=document.createElement('section'),title=document.createElement('h3'),list=document.createElement('ul');
  title.textContent=name;section.append(title,list);
  for(const key of here){
   const [icon,place]=DINO_TRAVEL_BOOK[key],date=cards[key],ready=near.includes(key);
   const item=document.createElement('li'),art=document.createElement('div'),image=document.createElement('span'),
    body=document.createElement('div'),name=document.createElement('b'),subtitle=document.createElement('small'),stamp=document.createElement('small');
   item.dataset.cardSeen=String(!!date);art.className='dino-card-art';art.dataset.scene=postcardArtType(key);
   art.setAttribute('aria-hidden','true');image.textContent=icon;art.append(image);
   body.className='dino-card-copy';name.textContent=DINO_POSTCARD_NOTES[key];subtitle.textContent=place;
   stamp.className='dino-card-stamp';stamp.textContent=date?'✓ '+when.format(new Date(date*CARE_DAY_MS)):'Por descubrir';
   body.append(name,subtitle,stamp);
   if(!date||ready){
    const btn=document.createElement('button');btn.type='button';btn.dataset.galleryCard=key;
    btn.textContent=ready?'Ver en el juego':'Ir →';btn.disabled=!active;
    btn.setAttribute('aria-label',(ready?'Volver al juego para guardar la postal en ':'Ir a ')+place);body.append(btn);
   }
   item.append(art,body);list.append(item);
  }
  content.append(section);
 }
 if(!visible.length){const p=document.createElement('p');p.className='dino-festival-context';p.textContent='✓ Ya tienes las '+keys.length+' postales.';content.append(p);}
 host.replaceChildren(content);
 if(focus)Array.from(host.querySelectorAll('button[data-gallery-card]')).find(b=>b.dataset.galleryCard===focus&&!b.disabled)?.focus({preventScroll:true});
}
function openPostcardGallery(){
 closeDinoDestinations(false);openNeedsPanel();
 const details=$('#dinoAlbum'),gallery=$('#dinoPostcardGallery');
 if(details)details.open=true;
 if(gallery)gallery.open=true;
 renderDinoAlbum();renderPostcardGallery();gallery?.querySelector('summary')?.focus({preventScroll:false});
}
function goToAlbumPostcard(key){
 if(!sceneRef||!player?.active||plotReturn||liveMeetVisit||guestShelter||isSleeping||!Object.hasOwn(DINO_POSTCARD_NOTES,key))return;
 const daily=currentPostcardStops().some(s=>s.key===key&&!s.done&&s.here);
 if(careMemory.postcardCollection?.[key]&&!daily)return;
 closeNeedsPanel();
 if(canTakePostcard(key)){syncPostcardShortcut();return;}
 const place=postcardTarget(key);
 if(place)travelToDinoSpot({...place,postcardKey:key},place.title);
}
function bindPostcardGallery(){
 $('#openPostcardGallery')?.addEventListener('click',openPostcardGallery);
 $('#dinoPostcardGallery')?.addEventListener('toggle',renderPostcardGallery);
 $('#dinoCardFilters')?.addEventListener('click',e=>{const b=e.target.closest('button[data-postcard-filter]');if(b)updateDinoCardFilter(b.dataset.postcardFilter);});
 $('#dinoPostcardGrid')?.addEventListener('click',e=>{const b=e.target.closest('button[data-gallery-card]');if(b&&!b.disabled)goToAlbumPostcard(b.dataset.galleryCard);});
}

function readPostcardAlbum(raw,today=postcardDay()){
 const records=new Map();
 for(const row of (Array.isArray(raw)?raw:[]).slice(-80)){
  if(!Array.isArray(row)||row.length!==3)continue;
  const [day,id,mask]=row;
  if(!Number.isSafeInteger(day)||day<today-23||day>today||typeof id!=='string'||
   !postcardRoutes(day).includes(id)||!Number.isInteger(mask)||mask<1||mask>7)continue;
  const key=day+':'+id, old=records.get(key)?.[2]??0;
  records.set(key,[day,id,old|mask]);
 }
 return [...records.values()].sort((a,b)=>a[0]-b[0]||a[1].localeCompare(b[1]));
}
function postcardMask(records,day,id){return records.find(r=>r[0]===day&&r[1]===id)?.[2]??0;}
function postcardTarget(key,scene=sceneRef){
 const place=dinoDestination(key);if(!place)return null;
 const frontage=place.side?(scene?.streetSides?.[place.side]?.lotFrontage??0):0;
 return {...place,x:place.x+(place.side?roadSign(place.side)*frontage:0)};
}
function postcardAtTarget(place,x,context){
 if(!place||!Number.isFinite(x)||context.inside||context.asleep||context.visiting||context.parcel||context.hidden)return false;
 return place.side===context.side&&Math.abs(place.x-x)<(place.key==='river'?98:115);
}
function postcardHere(place,scene=sceneRef){
 if(!scene||!player?.active)return false;
 return postcardAtTarget(place,logicalRoadX(player.x,scene),{inside:homeInside,asleep:isSleeping,visiting:!!(plotReturn||liveMeetVisit||guestShelter),parcel:!!scene.parcelView,hidden:!!hiddenAt,side:neighborhood?.side});
}
function capturePostcard(id,key){
 const day=postcardDay(),route=DINO_POSTCARD_ROUTES[id];
 if(!route||!postcardRoutes(day).includes(id)||!postcardHere(postcardTarget(key)))return false;
 const index=route.stops.indexOf(key);if(index<0)return false;
 const rows=readPostcardAlbum(careMemory.postcardAlbum,day),old=postcardMask(rows,day,id),bit=1<<index;
 if(old&bit)return false;
 const after=old|bit;
 const collection=readPostcardCollection(careMemory.postcardCollection,rows,day);
 careMemory={...careMemory,postcardCollection:{...collection,[key]:collection[key]??day},postcardAlbum:readPostcardAlbum([...rows,[day,id,after]],day)};
 notePetInteraction();showPetThought('📸');saveProgress();renderDinoAlbum();syncMissionCount();
 toast(after===7?'📮 Álbum: ruta «'+route.name+'» completada.':'📸 Postal guardada: '+DINO_POSTCARD_NOTES[key]+'.');
 renderPostcardMissions();syncPostcardShortcut();return true;
}
function currentPostcardStops(){
 const day=postcardDay(),records=readPostcardAlbum(careMemory.postcardAlbum,day);
 return postcardRoutes(day).flatMap(id=>DINO_POSTCARD_ROUTES[id].stops.map((key,i)=>{
  const place=postcardTarget(key);
  return {id,key,place,done:!!(postcardMask(records,day,id)&1<<i),here:postcardHere(place)};
 }));
}
function usePostcardStop(id,key){
 if(!sceneRef||!player?.active||plotReturn||liveMeetVisit||guestShelter)return;
 const item=currentPostcardStops().find(x=>x.id===id&&x.key===key);
 if(!item||item.done||!item.place)return;
 if(isSleeping){toast('🌙 Despierta a Dino antes de salir.');return;}
 closeDailyMissions();
 if(item.here){syncPostcardShortcut();return;}
 // The public fountain can be visited in solo mode too; do not require a live login.
 travelToDinoSpot({...item.place,postcardKey:key},item.place.title);
}
function renderPostcardMissions(){
 const host=$('#dinoPostcardRoutes');
 if(!host||$('#dinoMissionsPanel')?.hidden!==false)return;
 const stops=currentPostcardStops(),disabled=!!(plotReturn||liveMeetVisit||guestShelter);
 const sig=JSON.stringify([disabled,stops.map(({id,key,done,here})=>[id,key,done,here])]);if(host.dataset.sig===sig)return;host.dataset.sig=sig;
 const frag=document.createDocumentFragment();
 for(const id of postcardRoutes(postcardDay())){
  const route=DINO_POSTCARD_ROUTES[id],items=stops.filter(x=>x.id===id),n=items.filter(x=>x.done).length;
  const box=document.createElement('section'),title=document.createElement('h3'),list=document.createElement('ol');
  box.className='dino-postcard-route';title.textContent=route.icon+' '+route.name+' · '+n+'/3';box.append(title,list);
  for(const item of items){
   const li=document.createElement('li'),labels=document.createElement('div'),name=document.createElement('b'),detail=document.createElement('small'),btn=document.createElement('button');
   name.textContent=item.place.title;detail.textContent=DINO_POSTCARD_NOTES[item.key];labels.append(name,detail);li.append(labels);
   btn.type='button';btn.dataset.postcardRoute=id;btn.dataset.postcardPlace=item.key;
   btn.disabled=disabled||item.done;btn.textContent=item.done?'✓ Guardada':item.here?'Ver en el juego':'Ir →';
   btn.setAttribute('aria-label',(item.done?'Postal guardada en ':item.here?'Volver al juego para guardar la postal en ':'Ir a ')+item.place.title);
   li.append(btn);list.append(li);
  }
  if(n===3){const p=document.createElement('p');p.className='dino-festival-context';p.textContent='✓ Sello de esta ruta guardado en Recuerdos.';box.append(p);}
  frag.append(box);
 }
 host.replaceChildren(frag);
}
function syncPostcardShortcut(){
 const btn=$('#dinoPostcardShortcut');if(!btn)return;
 const daily=currentPostcardStops().find(s=>s.here&&!s.done);
 const found=daily??availableAlbumPostcard();
 if(btn.hidden===!!found)btn.hidden=!found;
 if(found&&(btn.dataset.postcardPlace!==found.key||btn.dataset.postcardRoute!==(found.id??''))){btn.dataset.postcardRoute=found.id??'';btn.dataset.postcardPlace=found.key;btn.title='Guardar postal en '+found.place.title;btn.setAttribute('aria-label',btn.title);}
}
function moreDinoPlanViews(){
 const blocked=!!(plotReturn||guestShelter||liveMeetVisit),scene=sceneRef;
 const safe=meters.energy>=24&&meters.thirst>=34&&!isSleeping&&!petLife.sick;
 const day=postcardDay(),x=homeInside?HOME_DOOR_X:player?.x??HOME_DOOR_X;
 return !blocked&&scene&&safe?DINO_MAP_GUIDE.filter(g=>!(g.key==='obsidian'&&careMemory.albumObsidian)).map((guide,i)=>{
  const sky=activitySkyBlock(guide.key,worldSceneLight?.isDay,localWeather);
  const state=homeInside?null:mapGuideState(guide,scene);
  const wait=sky||(state?.key==='wait'&&guide.near(x)?state.hint:null)||null;
  const rank=(state?.key==='play'?-8000:0)+(wait?27000:0)+Math.abs(guide.x-x)/2+((day+i*3)%11)*470;
  return {guide,wait,play:state?.key==='play'&&!wait,rank};
 }).sort((a,b)=>a.rank-b.rank).slice(0,3):[];
}
function renderMoreDinoPlans(){
 const panel=$('#dinoMorePlans');if(!panel)return;
 const views=moreDinoPlanViews();syncPlanCount({main:valleyRenderedPlan,more:views});
 panel.hidden=!views.length;
 const list=$('#dinoMorePlanList');
 const sig=JSON.stringify(views.map(v=>[v.guide.key,v.wait,v.play]));if(list.dataset.sig===sig)return;list.dataset.sig=sig;
 const previous=list.contains(document.activeElement)?document.activeElement.dataset.morePlan:null;
 list.replaceChildren(...views.map(({guide,wait,play})=>{
  const li=document.createElement('li'),labels=document.createElement('div'),title=document.createElement('b'),desc=document.createElement('small'),go=document.createElement('button');
  title.textContent=guide.title;desc.textContent=guide.area+(wait?' · '+wait:'');labels.append(title,desc);
  go.type='button';go.dataset.morePlan=guide.key;go.disabled=!!wait;go.textContent=wait?'Más tarde':play?'Empezar':'Ir →';
  go.setAttribute('aria-label',go.textContent+': '+guide.title);li.append(labels,go);return li;
 }));
 if(previous)Array.from(list.querySelectorAll('button')).find(b=>b.dataset.morePlan===previous&&!b.disabled)?.focus({preventScroll:true});
}
function useMoreDinoPlan(key){
 const g=DINO_MAP_GUIDE.find(guide=>guide.key===key),scene=sceneRef;
 if(!g||!scene||!player?.active||isSleeping||plotReturn||guestShelter||liveMeetVisit||petLife.sick)return;
 if(activitySkyBlock(key,worldSceneLight?.isDay,localWeather)){renderMoreDinoPlans();return;}
 const state=homeInside?{key:'route'}:mapGuideState(g,scene);
 if(!['play','route'].includes(state.key))return;
 closeDinoPlanPanel();
 if(state.key==='play')g.start(scene);else travelToDinoSpot(g,g.area);
}

function countDailyMissions(day,records,quest){
 const today=new Date(day*CARE_DAY_MS).toISOString().slice(0,10);
 return postcardRoutes(day).filter(id=>postcardMask(records,day,id)!==7).length+
  Number(quest?.day===today&&quest.claimed===false&&quest.progress<quest.target);
}
function dailyQuestForNow(){
 const day=new Date().toISOString().slice(0,10);
 if(capuOnlineAccount())return onlineDaily?.day===day?onlineDaily:null;
 if(dailyQuest?.day!==day)initDailyQuest();
 return dailyQuest;
}
function countAvailablePlans({main=null,offer=null,more=[],starter=false,social=false}={}){
 const keys=new Set(more.filter(r=>!r.wait).map(r=>'activity:'+r.guide.key));
 if(main)keys.add(main.mode==='activity'?'activity:'+main.id:
  main.mode==='neighbor'?'neighbor:'+main.id+':'+main.game:'main:'+main.key);
 if(offer)keys.add(offer.kind==='rematch'?'neighbor:'+offer.name+':'+offer.mode:
  ['fireflies','stones','crystals','fossils','hillrace','herd','mudtracks','pterosaur'].includes(offer.kind)?'activity:'+offer.kind:'offer:'+offer.kind);
 if(starter)keys.add('first-walk');
 if(social)keys.add('plaza-activity');
 return keys.size;
}
function renderHudCount({badgeId,detailId,buttonId,count,label,detail}){
 const badge=$('#'+badgeId),status=$('#'+detailId),button=$('#'+buttonId),value=String(count);
 if(badge){
  if(badge.hidden===!!count)badge.hidden=!count;
  if(badge.textContent!==value)badge.textContent=value;
 }
 if(status&&status.textContent!==detail)status.textContent=detail;
 if(button&&button.getAttribute('aria-description')!==label)button.setAttribute('aria-description',label);
}
function syncMissionCount(quest=dailyQuestForNow()){
 if(!gameStarted)return;
 const day=postcardDay(),n=countDailyMissions(day,readPostcardAlbum(careMemory.postcardAlbum,day),quest);
 const detail=n===0?'Ya completaste las misiones de hoy.':n===1?'Te queda 1 misión de hoy.':'Te quedan '+n+' misiones de hoy.';
 renderHudCount({badgeId:'dinoMissionCount',detailId:'dinoMissionCountDetail',buttonId:'openDailyMissions',count:n,label:detail,detail});
}
function syncPlanCount({main=null,more=null}={}){
 if(!gameStarted||!sceneRef||!player?.active)return;
 const accessible=!plotReturn&&!guestShelter&&!liveMeetVisit;
 const offer=accessible&&dinoOffer&&dinoOffer.expires>Date.now()&&!isSleeping?dinoOffer:null;
 const guiding=accessible&&!isSleeping&&firstWalk&&!firstWalk.hidden&&firstWalk.steps!==FIRST_WALK_ALL;
 const chosen=accessible?(main??pickValleyChoice(currentValleyChoices())):null;
 const options=accessible?(more??moreDinoPlanViews()):[];
 const n=countAvailablePlans({main:chosen,offer,more:options,starter:guiding,social:accessible&&!isSleeping&&valleyTogetherPeers().length>0});
 const detail=n===0?'No hay planes disponibles ahora.':n===1?'1 plan disponible ahora.':n+' planes disponibles ahora.';
 renderHudCount({badgeId:'dinoPlanCount',detailId:'dinoPlanCountDetail',buttonId:'openDinoPlan',count:n,label:detail,detail});
}

function updateDaily(){
 const online=capuOnlineAccount(),q=dailyQuestForNow();
 const text=q?(q.claimed?'🏆 Misión diaria completada · +5 💎':('🎯 '+q.title+' · '+q.progress+'/'+q.target+' · Premio: 5 💎')):online?'🎯 Misión diaria · esperando conexión':'🎯 Misión diaria';
 for(const id of ['#daily','#dailyStatus']){const el=$(id);if(el&&el.textContent!==text)el.textContent=text;}
 renderTreeMission();syncMissionCount(q);
}
function applyOnlineDaily(result,notify=false){
 const q=result?.quest;
 if(!q||!['apples','greet','explore'].includes(q.kind)||!/^\d{4}-\d{2}-\d{2}$/.test(q.day)||!Number.isInteger(q.progress))return;
 if(onlineDaily&&(q.day<onlineDaily.day||q.day===onlineDaily.day&&q.progress<onlineDaily.progress))return;
 if(!onlineDaily||q.day!==onlineDaily.day){lastDailyZone=null;lastDailyZoneAt=0;}
 onlineDaily=q;
 if(result.wallet){walletBalance=result.wallet;walletFresh=true;}
 if(notify&&result.newlyCredited){score+=10;toast('🏆 ¡Misión completada! +5 diamantes y +1 estrella del juego.');saveProgress();loadWallet();}
 updateDaily();updateHud();
}
function loadOnlineDaily(){
 if(!onlineRegistered||hiddenAt||onlineDailyLoading)return onlineDailyLoading;
 onlineDailyLoading=fetch('/api/game/daily',{headers:apiHeaders(),cache:'no-store',signal:globalThis.AbortSignal?.timeout?.(8500)})
  .then(async r=>{if(r.ok)applyOnlineDaily(await r.json());}).catch(()=>{}).finally(()=>{onlineDailyLoading=null;});
 return onlineDailyLoading;
}
function progressDaily(kind,evidence={}){
 if(capuOnlineAccount()){
  if(plotReturn||homeInside||isSleeping||liveRoom!==WORLD_LIVE_REQUEST||liveSocket?.readyState!==1||!onlineDaily||onlineDaily.claimed||onlineDaily.kind!==kind)return;
  try{liveSocket.send(JSON.stringify({type:'pet_daily_progress',kind,...evidence}));}catch(_){}
  return;
 }
 if(!dailyQuest||dailyQuest.claimed||dailyQuest.kind!==kind)return;
 dailyQuest.progress=Math.min(dailyQuest.target,dailyQuest.progress+1);
 if(dailyQuest.progress>=dailyQuest.target){dailyQuest.claimed=true;gems+=5;score+=10;toast('🏆 ¡Misión completada! +5 gemas locales y +10 puntos.');saveProgress();}
 saveDaily();updateDaily();
}
function updateExplorerQuest(zone){
 if(plotReturn||homeInside)return;
 if(capuOnlineAccount()){
  if(liveRoom!==WORLD_LIVE_REQUEST||liveSocket?.readyState!==1||isSleeping||onlineDaily?.kind!=='explore'||onlineDaily.claimed)return;
  const now=Date.now();if(zone===lastDailyZone&&now-lastDailyZoneAt<12000)return;
  lastDailyZone=zone;lastDailyZoneAt=now;progressDaily('explore');return;
 }
 if(dailyQuest?.kind==='explore'&&!dailyQuest.visited.includes(zone)){dailyQuest.visited.push(zone);progressDaily('explore');}
}

function updateHomeCareUI(){
 const btn=$('#cleanHome');if(btn){
  const progress=homeInside&&!!sceneRef?.litterClean;
  btn.hidden=!homeInside;btn.style.display=homeInside?'':'none';btn.disabled=progress;
  const count=guestShelter?Number(guestShelter.look?.litter)||0:poopCount;
  btn.textContent=progress?'🧹 Limpiando… ('+count+')':guestShelter?'🧹 Ayudar a limpiar'+(count?' ('+count+')':''):count?'🧹 Limpiar casa ('+count+')':'🧹 Limpiar casa';
 }
 sceneRef?.litterWaste?.forEach((obj,i)=>obj.setVisible(i<(guestShelter?Number(guestShelter.look?.litter)||0:poopCount)));
}
const LITTER_SCOOP_MS=390;
function litterScoopStep(elapsed){
 const t=Math.max(0,Math.min(1,elapsed/LITTER_SCOOP_MS)),lift=Math.max(0,(t-.48)/.52);
 return {picked:t>=.48,done:t>=1,x:t<.48?12*(1-t/.48):-27*lift,y:t<.48?-22*(1-t/.48):-Math.sin(lift*Math.PI/2)*49,alpha:1-.81*lift};
}
function cleanHouse(){
 stopRoomSofa();
 if(guestShelter){if(!Number(guestShelter.look?.litter)){toast('🧹 Este refugio ya está limpio.');return;}sendShelterMessage('shelter_clean');return;}
 const scene=sceneRef;
 if(!homeInside||plotReturn||!player?.active||!scene||scene.litterClean)return;
 if(scene.litterVisit){toast('🧹 Espera a que '+petName+' termine de usar la caja.');return;}
 if(!poopCount){toast('✨ Tu casa ya está limpia.');return;}
 const g=scene.litterScoop??=(scene.add.graphics().setName('litter-scoop').setDepth(DINO_FRONT_DEPTH+.26));
 g.clear().setVisible(true);
 scene.litterClean={at:scene.time.now,x:0,y:0,picked:false};
 prepareLitterScoop(scene);updateHomeCareUI();
}
function prepareLitterScoop(scene){
 const r=scene.litterClean,pile=scene.litterWaste?.[poopCount-1];
 r.x=roomFixedX('litter')+(pile?.x??0);r.y=roomFixedY('litter')+(pile?.y??0);
 r.picked=false;
}
function stopLitterCleaning(scene=sceneRef,complete=false){
 if(!scene?.litterClean)return;
 scene.litterClean=null;scene.litterScoop?.clear().setVisible(false);updateHomeCareUI();
 if(!complete)saveProgress();
}
function updateLitterCleaning(scene,time){
 const r=scene.litterClean;if(!r)return;
 if(!homeInside||plotReturn||!player?.active){stopLitterCleaning(scene);return;}
 const step=litterScoopStep(time-r.at),g=scene.litterScoop;
 if(step.picked&&!r.picked&&poopCount){
  r.picked=true;poopCount--;playDinoSound('litterScoop');
  if(!poopCount)firstLitterAt=0;
  updateHomeCareUI();refreshMood();
 }
 if(step.done){
  if(poopCount){r.at=time;prepareLitterScoop(scene);return;}
  stopLitterCleaning(scene,true);meters.happiness=Math.min(100,meters.happiness+12);lastActivity='cleanHome';
  rememberPetCare('cleanHome');if(!isSleeping)showPetThought('💚');
  updateHud();refreshMood();saveProgress();toast('🧹 ¡La caja de arena ya está limpia!');return;
 }
 const x=r.x+step.x,y=r.y+step.y,alpha=step.alpha;
 g.clear();
 g.lineStyle(5,0x704f3c,alpha);g.lineBetween(x-21,y-20,x-3,y-2);
 g.lineStyle(2.2,0xd3a36a,alpha);g.lineBetween(x-21,y-20,x-3,y-2);
 g.fillStyle(0x567c78,alpha);g.fillRoundedRect(x-11,y-6,23,11,3);
 g.fillStyle(0x9cc8b6,alpha);g.fillRoundedRect(x-10,y-8,20,7,3);
 g.lineStyle(1,0x395954,alpha);
 for(let i=0;i<3;i++)g.lineBetween(x-6+i*5,y-6,x-5+i*5,y-2);
 if(step.picked){g.fillStyle(0x805038,alpha);g.fillEllipse(x,y-8,11,5);}
}
function addLitterWaste(now=Date.now()){
 if(poopCount>=5){nextPottyAt=now+POTTY_INTERVAL;return;}
 if(!poopCount)firstLitterAt=now;poopCount++;nextPottyAt=now+POTTY_INTERVAL;
 updateHomeCareUI();toast('💩 '+petName+' ha usado su caja de arena.');saveProgress();reportPetSnapshot(true);
}
function beginLitterVisit(scene){
 if(scene.litterVisit||scene.litterClean||!homeInside||!player?.active||isSleeping)return;
 if(poopCount>=5){nextPottyAt=Date.now()+POTTY_INTERVAL;return;}
 beginCareBeat(750);specialAnim='dino-seated';specialAnimUntil=Date.now()+740;
 scene.litterVisit=scene.time.delayedCall(500,()=>{
  scene.litterVisit=null;
  if(homeInside&&!hiddenAt&&!isSleeping&&!scene.bedWalk&&player?.active&&Math.abs(player.x-roomFixedX('litter'))<56)addLitterWaste();
 });
}
function advanceDinoPassiveNeeds(m,seconds,{inside=false,walking=false,sleeping=false,plaza=false,hot=false,litter=0}={}){
 const elapsed=Math.max(0,Math.min(3,Number(seconds)||0));
 const hunger=inside?.022:.044;
 const thirst=inside?(sleeping?.016:.024):plaza?.037:.047;
 const hygiene=!inside&&walking?.026:.012;
 const fun=.015+(inside?Math.min(5,litter)*.003:0);
 m.hunger=Math.max(0,m.hunger-hunger*elapsed);
 m.thirst=Math.max(0,m.thirst-(thirst+(!inside&&hot?.008:0))*elapsed);
 m.clean=Math.max(0,m.clean-hygiene*elapsed);
 m.happiness=Math.max(0,m.happiness-fun*elapsed);
 if(!sleeping)m.energy=Math.max(0,m.energy-(walking?.038:.009)*elapsed);
}
const DINO_SLEEP_POTTY_GRACE=45*60000,DINO_POTTY_MIN_AWAY=60000;
function dinoOfflineLitter({inside=false,sleeping=false,from=0,now=0,due=0,count=0,first=0}={}){
 const unchanged={count,next:due,first};
 if(!inside||!Number.isFinite(from)||!Number.isFinite(now)||!Number.isFinite(due)||from<=0||due<=0||now-from<DINO_POTTY_MIN_AWAY)return unchanged;
 // A long absence can include a brief trip out of bed. Keep the saved rest pose on return.
 const firstTrip=Math.max(due+(sleeping?DINO_SLEEP_POTTY_GRACE:0),from+DINO_POTTY_MIN_AWAY);
 if(now<firstTrip)return unchanged;
 const elapsedTrips=1+Math.floor((now-firstTrip)/POTTY_INTERVAL);
 const added=Math.max(0,Math.min(5-count,elapsedTrips));
 return {count:count+added,next:firstTrip+elapsedTrips*POTTY_INTERVAL,first:count||!added?first:firstTrip};
}

function applyOfflineProgress(savedAt,now=Date.now()){
 const elapsed=Math.max(0,Math.min(30*86400000,now-(Number(savedAt)||now)))/60000;
 if(!elapsed)return;
 const sleeping=isSleeping;
 const own=homeInside&&(!gameStarted||(!guestShelter&&!plotReturn&&!invitedShelter));
 const litter=dinoOfflineLitter({inside:own,sleeping,from:Number(savedAt),now,due:nextPottyAt,count:poopCount,first:firstLitterAt});
 poopCount=litter.count;firstLitterAt=litter.first;nextPottyAt=litter.next;
 meters.hunger=Math.max(0,meters.hunger-elapsed*(sleeping?.03:.075));
 meters.thirst=Math.max(0,meters.thirst-elapsed*(sleeping?.035:.095));
 meters.clean=Math.max(0,meters.clean-elapsed*(sleeping?.014:.026));
 // Being away changes physical needs, but doesn't take away the fun you shared.
 meters.energy=sleeping?Math.min(100,meters.energy+elapsed*.4):Math.max(0,meters.energy-elapsed*.038);
}
const SHELTER_TYPES={house:'Casa',cave:'Cueva',tent:'Tienda de campaña',cabin:'Cabaña',castle:'Castillo',chalet:'Chalet',garage:'Garaje',palace:'Palacio de Cristal',villa:'Villa Termal'};
const SHELTER_PALETTES={forest:'Bosque',sand:'Arena',moon:'Luna'};
const SHELTER_ENTRIES={arch:'Arco',square:'Recta',canopy:'Con alero'};
const DINO_SHOP_PACKS={
 diamonds_pack:{name:'10 diamantes',detail:'💎 Para visitar otras Tierras.',quantity:10,currency:'diamonds'},
 game_stars_pack:{name:'15 estrellas del juego',detail:'⭐ Para bromas y otras acciones del juego.',quantity:15,currency:'stars'},
};
const DINO_SHOP_VEHICLES={scooter:{name:'Patinete',detail:'🛴 Gratis. Puedes volver a equiparlo cuando quieras.'},
 bike:{name:'Bicicleta',detail:'🚲 Cambia tu patinete por una bici.'},
 motorbike:{name:'Moto',detail:'🏍️ Cambia tu patinete por una moto.'}};
let dinoShopFilter='all';
const LUXURY_SHELTERS={palace:{name:'Palacio de Cristal',detail:'Torres de vidrio, vitrales y un salón luminoso.'},villa:{name:'Villa Termal',detail:'Terrazas de piedra y un refugio junto al agua.'}};
const SHELTER_DECOR={
 none:{name:'Sin adornos'},pots:{name:'Macetas'},
 fern:{name:'Helechos del bosque',zone:'forest',hint:'Descubre el Bosque Antiguo.'},
 trail_crystals:{name:'Cristales del sendero',zone:'cave',hint:'Descubre las Grutas Cristalinas.'},
 golden_lanterns:{name:'Faroles dorados',paid:true},
 crystal_entry:{name:'Umbral de amatista',paid:true},
 starlight_garland:{name:'Guirnalda estelar',paid:true},
 aurora_lights:{name:'Luces de Aurora',paid:true,detail:'Faroles y reflejos en verde, lila y azul.'},
 jade_garden:{name:'Jardín de Jade',paid:true,detail:'Bambú, plantas y una fuente de piedra.'},
 vine_pergola:{name:'Pérgola de enredaderas',paid:true,detail:'Madera, parra y un rincón de sombra.'},
 blossom_porch:{name:'Porche en flor',paid:true,detail:'Jardineras rosadas y un arco de flores.'},
 stone_fountain:{name:'Fuente de piedra luna',paid:true,detail:'Dos pilas de piedra y reflejos azulados.'},
 bamboo_fence:{name:'Valla de bambú y sendero',paid:true,detail:'Bambú atado y piedras hasta la puerta.'},
 firefly_garden:{name:'Jardín de luciérnagas',paid:true,detail:'Flores violetas y puntitos de luz.'}
};
const DINO_NURSERY_COSMETICS=Object.freeze({
 nursery_quilt:{name:'Manta de nubes',detail:'Una mantita bordada para el borde del nido.'},
 nursery_plush:{name:'Triceratops de peluche',detail:'Un compañero blandito junto al nido.'},
 nursery_mobile:{name:'Móvil de estrellas',detail:'Estrellas doradas y una luna sobre el nido.'},
 nursery_lamp:{name:'Luz de luciérnaga',detail:'Una lamparita ámbar con un brillo suave.'},
});
function readNurseryCosmetics(raw){
 return Array.isArray(raw)?[...new Set(raw.filter(k=>typeof k==='string'&&Object.hasOwn(DINO_NURSERY_COSMETICS,k)))].slice(0,4):[];
}
function nurseryCosmeticsActive(look=shelterAppearance){
 return readNurseryCosmetics(look?.nursery).filter(ownsShelterProduct);
}
function equipNurseryCosmetic(id){
 if(!Object.hasOwn(DINO_NURSERY_COSMETICS,id)||!ownsShelterProduct(id))return false;
 const current=new Set(readNurseryCosmetics(shelterAppearance.nursery));
 if(current.has(id))current.delete(id);else current.add(id);
 shelterAppearance={...shelterAppearance,nursery:[...current]};
 if(shelterDraft)shelterDraft.nursery=[...current];
 saveProgress();return true;
}
const DINO_HOUSE_SIGN={house_sign:{name:'Cartel personalizado',detail:'Pon un nombre propio en la fachada y cámbialo las veces que quieras.'}};
function dinoHouseSign(raw){
 if(typeof raw!=='string')return '';
 const clean=raw.normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu,' ').trim().replace(/ +/g,' ');
 return clean.length<=26&&/^[\p{L}\p{N} &'’!-]+$/u.test(clean)&&!/(?:https?|telegram|whatsapp)/iu.test(clean)?clean:'';
}
let shelterAppearance={type:'house',palette:'forest',entry:'arch',decor:'none',flag:'',sign:''};
let shelterDraftShopPreview=false;
let shelterDiscovery=[],shelterDraft=null,shelterMode='edit',shelterShop=null,shelterFocus=null,shelterInvoicePending=false,shelterShopLoading=null,shelterSession=0;
const owns=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
function readShelter(raw){
 const s=raw&&typeof raw==='object'?raw:{};
 return {
  appearance:{type:owns(SHELTER_TYPES,s.type)?s.type:'house',palette:owns(SHELTER_PALETTES,s.palette)?s.palette:'forest',
   entry:owns(SHELTER_ENTRIES,s.entry)?s.entry:'arch',decor:owns(SHELTER_DECOR,s.decor)?s.decor:'none',flag:s.flag==='ES'?'ES':'',sign:dinoHouseSign(s.sign),nursery:readNurseryCosmetics(s.nursery)},
  discovered:Array.isArray(s.discovered)?[...new Set(s.discovered.filter(k=>k==='forest'||k==='cave'))]:[]
 };
}
function ownsShelterProduct(id){return !!shelterShop?.items?.some(item=>item.id===id&&item.owned===true);}
const DINO_RIDES=Object.freeze({
 scooter:Object.freeze({icon:'🛴',label:'Patinete',radius:7}),
 bike:Object.freeze({icon:'🚲',label:'Bicicleta',radius:13}),
 motorbike:Object.freeze({icon:'🏍️',label:'Moto',radius:14})
});
let dinoVehicle='scooter';
function normalizeDinoVehicle(sku){return typeof sku==='string'&&Object.hasOwn(DINO_RIDES,sku)?sku:'scooter';}
function activeDinoRideSku(){
 const sku=normalizeDinoVehicle(dinoVehicle);
 return sku==='scooter'||ownsShelterProduct(sku)?sku:'scooter';
}
function syncDinoRideButton(){
 const button=$('#skate'),ride=sceneRef?.scooter,sku=ride?.sku??activeDinoRideSku(),vehicle=DINO_RIDES[sku];
 if(button){
  button.textContent=vehicle.icon+' '+(ride?'Bajar':vehicle.label);
  button.setAttribute('aria-pressed',String(!!ride));
  button.setAttribute('aria-label',(ride?'Bajar de: ':'Montar: ')+vehicle.label);
 }
}
function setDinoVehicle(sku){
 if(typeof sku!=='string'||!Object.hasOwn(DINO_RIDES,sku)||(sku!=='scooter'&&!ownsShelterProduct(sku)))return false;
 if(dinoVehicle!==sku){dinoVehicle=sku;saveProgress();}
 const scene=sceneRef,old=scene?.scooter;
 if(old&&old.sku!==sku&&player?.active){
  scene.scooter=buildDinoRide(scene,sku);
  scene.scooter.pose=old.pose==='brake'?'brake':'glide';scene.scooter.previousSpeed=old.previousSpeed;
  old.deck.destroy();updateScooter(scene,0);
 }
 syncDinoRideButton();return true;
}
const DINO_WARDROBE=Object.freeze({
 wool_hat:{name:'Gorro de lana',detail:'Un gorro de punto con pompón. Solo cambia el aspecto.'},
 winter_coat:{name:'Abrigo de invierno',detail:'Abrigo acolchado de color petróleo. Solo cambia el aspecto.'}
});
let dinoWardrobe={};
function readDinoWardrobe(raw){
 return Object.fromEntries(Object.keys(DINO_WARDROBE).filter(id=>raw?.[id]===true).map(id=>[id,true]));
}
function dinoWardrobeEquipped(sku){return owns(DINO_WARDROBE,sku)&&dinoWardrobe[sku]===true&&ownsShelterProduct(sku);}
function setDinoWardrobe(sku){
 if(!owns(DINO_WARDROBE,sku)||!ownsShelterProduct(sku)||cloudRestorePending)return false;
 dinoWardrobe=readDinoWardrobe({...dinoWardrobe,[sku]:!dinoWardrobe[sku]});
 if(sceneRef)updateDinoWardrobe(sceneRef,player?.anims.currentAnim?.key);
 saveProgress();return true;
}
function ownsShelterType(id){return owns(SHELTER_TYPES,id)&&(!owns(LUXURY_SHELTERS,id)||ownsShelterProduct(id));}
function ownsShelterDecor(id){
 const dec=SHELTER_DECOR[id];if(!dec)return false;
 return dec.paid?ownsShelterProduct(id):!dec.zone||shelterDiscovery.includes(dec.zone);
}
function canApplyShelter(choice){return !!choice&&ownsShelterType(choice.type)&&ownsShelterDecor(choice.decor)&&(!choice.sign||!!dinoHouseSign(choice.sign)&&ownsShelterProduct('house_sign'));}
function effectiveShelter(pending=false){
 const choice=pending&&shelterDraft?shelterDraft:shelterAppearance;
 if(pending||canApplyShelter(choice))return choice;
 return {...choice,type:ownsShelterType(choice.type)?choice.type:'house',decor:ownsShelterDecor(choice.decor)?choice.decor:'none',sign:ownsShelterProduct('house_sign')?dinoHouseSign(choice.sign):''};
}
function discoverShelterMaterial(x){
 const key=x>=11800?'cave':x>4320&&x<8500?'forest':null;if(!key||shelterDiscovery.includes(key))return;
 shelterDiscovery.push(key);
 toast(key==='forest'?'🌿 Nuevo adorno: helechos del bosque. Pruébalo en Refugio.':'💎 Nuevo adorno: cristales del sendero. Pruébalo en Refugio.');
 saveProgress();
 if(!$('#shelterHub')?.hidden)renderShelterEditor();
}
function matchDinoIdentity(a,b){
 return !!a&&!!b&&Number(a.bornAt)===Number(b.bornAt);
}
function mergeRecentPlacement(remote,local){
 if(!matchDinoIdentity(remote,local))return remote;
 const l=readFirstWalk(local.firstWalk),r=readFirstWalk(remote.firstWalk);
 if(l||r){
  const mergedWalk=l&&r?{steps:l.steps|r.steps,hidden:saveTime(local)>saveTime(remote)?l.hidden:r.hidden,dismissed:l.dismissed||r.dismissed}:l||r;
  if(JSON.stringify(mergedWalk)!==JSON.stringify(remote.firstWalk))remote={...remote,firstWalk:mergedWalk};
 }
 const ts=Number(local.placeChangedAt);
 if(!Number.isFinite(ts)||ts<=Math.max(Number(remote.placeChangedAt)||0,saveTime(remote)))return remote;
 return {...remote,placeChangedAt:ts,homeInside:!!local.homeInside,isSleeping:!!local.isSleeping,
  insideWorldX:local.insideWorldX,homeReturnX:local.homeReturnX,worldX:local.worldX};
}
function markDinoPlacement(){placeChangedAt=Math.max(placeChangedAt+1,Date.now());}
const DINO_CRYSTAL_X=[1450,3440,6150,8350,10800,13200];
let soloCrystalPickups=new Set();
function readSoloCrystalPickups(raw){
 return new Set(Array.isArray(raw)?raw.filter(x=>DINO_CRYSTAL_X.includes(x)):[]);
}
let legacyMedals=0;
function restoreSavedState(s){
 if(!s||typeof s!=='object'||!s.meters||!Number.isFinite(Number(s.bornAt)))return false;
 score=Math.max(0,Number(s.score)||0);legacyMedals=Math.max(0,Math.min(10000,Math.floor((Number(s.version)>=18?Number(s.legacyMedals):score)||0)));inventory=Math.max(0,Number(s.inventory)||0);
 bornAt=Number(s.bornAt)>0?Number(s.bornAt):Date.now();firstWalk=readFirstWalk(s.firstWalk);
 for(const k of Object.keys(meters)){const v=Number(s.meters[k]??meters[k]);if(Number.isFinite(v))meters[k]=Math.max(0,Math.min(100,v));}
 isSleeping=!!s.isSleeping;homeInside=isSleeping||!!s.homeInside;
 placeChangedAt=Math.max(0,Number(s.placeChangedAt)||0);insideWorldX=Math.max(1300,Math.min(1900,Number(s.insideWorldX)||1600));
 poopCount=Math.max(0,Math.min(5,Math.floor(Number(s.poopCount)||0)));firstLitterAt=poopCount?(Number(s.firstLitterAt)||Number(s.savedAt)||Date.now()):0;nextPottyAt=Number(s.nextPottyAt)>0?Number(s.nextPottyAt):Date.now()+POTTY_INTERVAL;
 lastActivity=String(s.lastActivity||(isSleeping?'sleep':'idle'));
 homeReturnX=Math.max(110,Math.min(WORLD_W-120,Number(s.homeReturnX)||1600));
 savedWorldX=Math.max(110,Math.min(WORLD_W-120,Number(s.worldX)||110));gems=Math.max(0,Number(s.gems)||0);soloCrystalPickups=readSoloCrystalPickups(s.soloCrystalPickups);
 if(s.name)petName=String(s.name).slice(0,16);if(s.sex==='hembra'||s.sex==='macho')sex=s.sex;
 if(/^#[0-9a-f]{6}$/i.test(s.color||''))color=s.color;
 dinoVehicle=normalizeDinoVehicle(s.dinoVehicle);syncDinoRideButton();
 festiveSelection=readFestiveSelection(s.festiveSelection);petLife=normalizePetLife(s.life);careMemory=readCareMemory(s.careMemory);dinoNeighborMemory=readDinoNeighborMemory(s.nm);dinoPlanHistory=readDinoPlanHistory(s.dinoPlanHistory);valleyGuide=readValleyGuide(s.valleyGuide);petThermal=normalizeThermal(s.petThermal);seenSocialEffects=Array.isArray(s.seenSocialEffects)?s.seenSocialEffects.filter(Number.isInteger).slice(-150):[];appliedGameMeals=Array.isArray(s.appliedGameMeals)?s.appliedGameMeals.filter(x=>typeof x==='string').slice(-36):[];
 dinoWardrobe=readDinoWardrobe(s.wardrobe);
 const shelter=readShelter(s.shelter);shelterAppearance=shelter.appearance;shelterDiscovery=shelter.discovered;
 applyOfflineProgress(s.savedAt);return true;
}
function loadProgress(){
 if(capuSyncActive||capuSyncMode==='hold')return;
 for(const key of [SAVE_KEY,'dinomundo-save-v4']){
  try{const save=decodeSave(localStorage.getItem(key));if(save&&(!localSave||saveTime(save)>saveTime(localSave)))localSave=save;}
  catch(error){console.warn('No se pudo cargar el progreso local',error);}
 }
 if(localSave){localProgressLoaded=restoreSavedState(localSave);return;}
 try{
  const creation=JSON.parse(localStorage.getItem(CREATION_KEY)||'null');
  if(creation?.name)petName=String(creation.name).slice(0,16);
  if(creation?.sex==='hembra'||creation?.sex==='macho')sex=creation.sex;
  if(/^#[0-9a-f]{6}$/i.test(creation?.color||''))color=creation.color;
 }catch(error){console.warn('No se pudo cargar la configuración local',error);}
}
function dinoPlacementSnapshot(){
 return {homeInside,placeChangedAt,insideWorldX:homeInside?(player?.x??insideWorldX):insideWorldX,
  worldX:homeInside?homeReturnX:(player?.x??savedWorldX),homeReturnX,isSleeping};
}
function saveProgress(){
 if(cloudRestorePending||hiddenAt||capuSyncMode==='hold'||capuSyncActive&&!capuSyncReady)return;
 const placement=neighborhood?.placement??plotReturn?.placement??((guestShelter||canEnterGuestShelter())?liveMeetOrigin?.placement:null)??dinoPlacementSnapshot();
 const data={version:18,legacyMedals,life:petLife,firstWalk:readFirstWalk(firstWalk),firstLitterAt,dinoVehicle,festiveSelection,careMemory:readCareMemory(careMemory),nm:dinoNeighborMemory,dinoPlanHistory:readDinoPlanHistory(dinoPlanHistory),valleyGuide,petThermal,seenSocialEffects,appliedGameMeals,...placement,poopCount,nextPottyAt,name:petName,sex,color,score,inventory,bornAt,meters,lastActivity,gems,soloCrystalPickups:[...soloCrystalPickups],wardrobe:readDinoWardrobe(dinoWardrobe),shelter:{...shelterAppearance,discovered:shelterDiscovery},savedAt:Date.now()};
 const raw=JSON.stringify(data);if(capuSyncActive){capuSyncChanged(raw);return;}cacheProgress(cloudSaveUnverified?JSON.stringify({...data,cloudUnverified:true}):raw);queueCloudSave(raw);
}
function saveCreation(){
 if(cloudRestorePending||capuSyncActive)return;
 const input=$('#nameInput');petName=(input?.value??petName).trim().slice(0,16)||'Dino';
 const data=JSON.stringify({name:petName,sex,color,updatedAt:Date.now()});
 try{localStorage.setItem(CREATION_KEY,data);}catch(e){console.warn('No se pudo guardar la configuración local',e);}
 saveProgress();
}
function ageInfo(){const days=Math.floor(Math.max(0,Date.now()-bornAt)/86400000);const stage=days<3?'Bebé':days<10?'Joven':days<35?'Adulto':'Anciano';const nextStageDays=days<3?3-days:days<10?10-days:days<35?35-days:null;const scale=days<3?.9+(days*.025):days<10?.975+(days-3)*.022:days<35?1.13+Math.min(.09,(days-10)*.0037):1.22;const activity=stage==='Bebé'?'curioso':stage==='Joven'?'juguetón':stage==='Adulto'?'equilibrado':'tranquilo';return {days,stage,scale,nextStageDays,activity};}
const WORLD_W = 14000, GROUND_Y = 440, DINO_TRAIL_CENTER_Y=GROUND_Y-13;
const SHARED_PLAZA_LEFT=3040,SHARED_PLAZA_RIGHT=3860,SHARED_PLAZA_MID=3450;
const onSharedPlaza=x=>Number.isFinite(x)&&x>=SHARED_PLAZA_LEFT&&x<=SHARED_PLAZA_RIGHT;
const RIVER_LEFT=3920,RIVER_RIGHT=4310,RIVER_WATER_Y=GROUND_Y+8;
const LAKE_X=850,LAKE_WATER_LEFT=530,LAKE_WATER_RIGHT=1170,LAKE_FORD_Y=GROUND_Y,LAKE_SURFACE_Y=LAKE_FORD_Y-5;
function lakeFootContact(x,footY){
 return x>LAKE_WATER_LEFT&&x<LAKE_WATER_RIGHT&&footY>=LAKE_SURFACE_Y;
}
function riverFootContact(x,footY,grounded){
 if(x<=RIVER_LEFT+5||x>=RIVER_RIGHT-5)return '';
 if(footY>=RIVER_WATER_Y-1)return 'water';
 // Stepping stones sit just above the shallow surface; impact makes a
 // small displacement at their edge, not the spray of a direct water drop.
 return grounded&&footY>=RIVER_WATER_Y-25?'wet-stone':'';
}
// The atlas aligns its feet at y=132 on a 144px frame. Start above the terrain,
// including for the largest adults, so Arcade never starts inside a floor tile.
const OUTDOOR_SPAWN_Y=GROUND_Y-82;
const DINO_FRONT_DEPTH=5, NPC_REAR_LANE=6;
function outdoorSpawnX(x){return x>3890&&x<4340?(x<4115?3870:4360):x;}
function changeDepth(object,depth){if(object&&object.depth!==depth)object.setDepth(depth);}
loadProgress();
cloudRestorePending=!!telegramCloud()?.getItem||new URLSearchParams(location.search).get('capurex')==='1';
initDailyQuest();

function hexColor(hex) { return Number.parseInt(hex.replace('#',''),16); }
const REX_ART_URL='https://raw.githubusercontent.com/diegus1988-cell/tamagotchi-models/96242d13192ec6ef1fc62c0d4be755c7d40d48cf/art/rex/';
const REX_POSES_URL='https://raw.githubusercontent.com/diegus1988-cell/tamagotchi-models/bb6bb8b22bf1c01908be319abe75ec7a9b026523/art/rex/poses-v1.webp';
let rexPoses=null,rexPosesPromise=null,previewPosesQueued=false;
const DINO_BOOT_ART_BUDGET=1250;
function deferDinoArt(task,timeout=900){
 if(typeof window.requestIdleCallback==='function')window.requestIdleCallback(task,{timeout});
 else setTimeout(task,40);
}
function warmPreviewBodyPoses(){
 if(previewPosesQueued||rexPosesPromise||gameStarted||dinoStarting||!getReadyRexArt())return;
 previewPosesQueued=true;
 deferDinoArt(()=>{
  previewPosesQueued=false;
  if(!gameStarted&&!dinoStarting)void requestRexPoses();
 });
}
function applyDinoArtWhenReady(){
 const scene=sceneRef;
 if(!gameStarted||!scene||!player?.active||scene.rexRefreshQueued)return;
 if(scene.activeSoccerBalls?.size){scene.rexRefreshAfterBall=true;return;}
 scene.rexRefreshQueued=true;
 deferDinoArt(()=>{
  scene.rexRefreshQueued=false;
  if(scene!==sceneRef||!player?.active||!getReadyRexArt())return;
  if(scene.activeSoccerBalls?.size){scene.rexRefreshAfterBall=true;return;}
  const needsPoses=!!rexPoses&&!scene.rexPosesApplied,force=!!scene.rexForceAfterBall||needsPoses;
  scene.rexRefreshAfterBall=false;scene.rexForceAfterBall=false;
  if(force||scene.rexVisualKey!==rexArtKey())refreshDinoAppearance(force);
 });
}
async function waitForDinoBootArt(){
 if(getReadyRexArt())return;
 let timeout;
 try{await Promise.race([requestRexArt(),new Promise(resolve=>{timeout=setTimeout(resolve,DINO_BOOT_ART_BUDGET);})]);}
 finally{clearTimeout(timeout);}
}
function warmGameArt(scene){
 if(!homeInside&&!plotReturn)void requestFlyingArt();
 if(!homeInside&&!plotReturn&&player?.x>=0&&player?.x<2750)void requestBrachiosaurArt();
 if(!scene.worldPosesQueued){
  scene.worldPosesQueued=true;
  deferDinoArt(()=>{if(scene===sceneRef)void requestRexPoses();});
 }
 if(!homeInside&&!plotReturn&&!scene.neighborsQueued){
  scene.neighborsQueued=true;
  deferDinoArt(()=>{if(scene===sceneRef)void requestNpcArt();});
 }
}

function requestRexPoses(){
 if(typeof Image!=='function')return Promise.resolve(null);
 if(rexPosesPromise)return rexPosesPromise;
 rexPosesPromise=new Promise(resolve=>{
  const im=new Image();im.crossOrigin='anonymous';im.decoding='async';
  const timer=setTimeout(()=>resolve(null),4400);
  im.onload=()=>{
   clearTimeout(timer);
   if(im.naturalWidth===640&&im.naturalHeight===720)rexPoses=im;
   resolve(rexPoses);
   if(!rexPoses)return;
   if(gameStarted)applyDinoArtWhenReady();else if(!dinoStarting)renderDinoAdoption(false);
  };
  im.onerror=()=>{clearTimeout(timer);rexPosesPromise=null;resolve(null);};im.src=REX_POSES_URL;
 });
 return rexPosesPromise;
}
function rexPoseRow(age,variant){
 return age===0?(variant==='hembra'?1:0):Math.min(4,age+1);
}
function paintRexPoseRow(ctx,w,h,cols,row,frame,column,breath=1,shift=0,tilt=0,variant='macho'){
 const x=(frame%cols)*w,y=Math.floor(frame/cols)*h;
 ctx.save();ctx.beginPath();ctx.rect(x,y,w,h);ctx.clip();ctx.clearRect(x,y,w,h);
 // All poses share the same floor baseline; breaths and greeting nods do not move the feet.
 const width=(row>=2&&variant==='hembra'?w*.965:w);
 ctx.translate(x+w/2+shift,y+132);if(tilt)ctx.rotate(tilt);
 ctx.drawImage(rexPoses,column*w,row*h,w,h,-width/2,-132*breath,width,h*breath);
 ctx.restore();
}
function applyRexBodyPoses(ctx,w,h,cols,age,variant){
 if(!rexPoses)return;
 const row=rexPoseRow(age,variant);
 const appearance=(f,c,b=1,x=0,t=0)=>paintRexPoseRow(ctx,w,h,cols,row,f,c,b,x,t,variant);
 for(let i=0;i<4;i++){appearance(i,0,[1,1.016,1.008,.992][i]);appearance(18+i,0,[1,1.005,1.005,.998][i]);}
 for(let i=0;i<4;i++){
  appearance(66+i,1,[.988,1,1.022,1][i],[0,-1,1,0][i],[0,-.013,.018,0][i]);
  appearance(70+i,2,[1,1.009,1.004,.995][i]);
 }
 appearance(60,3,1);appearance(61,3,1.018);
 appearance(62,3,.982);appearance(63,3,.965);
 appearance(64,1,1);appearance(65,1,1.021,1,.014);
}
const rexArtCache=new Map();
const rexAgeIds={'Bebé':0,'Joven':1,'Adulto':2,'Anciano':3};
let dinoStarting=false;
function rexArtKey(stage=ageInfo().stage,variant=sex){return (rexAgeIds[stage]??0)+'-'+(variant==='hembra'?'hembra':'macho');}
function getReadyRexArt(){return rexArtCache.get(rexArtKey())?.image||null;}
function requestRexArt(stage=ageInfo().stage,variant=sex){
 if(typeof Image!=='function')return Promise.resolve(null);
 const key=rexArtKey(stage,variant);
 if(rexArtCache.has(key))return rexArtCache.get(key).promise;
 const entry={image:null,promise:null};
 rexArtCache.set(key,entry);
 entry.promise=new Promise(resolve=>{
  const image=new Image();image.crossOrigin='anonymous';image.decoding='async';
  const timer=setTimeout(()=>{if(rexArtCache.get(key)===entry&&!entry.image)rexArtCache.delete(key);resolve(null);},5500);
  image.onload=()=>{
   clearTimeout(timer);
   if(image.naturalWidth!==960||image.naturalHeight!==1440){if(rexArtCache.get(key)===entry)rexArtCache.delete(key);resolve(null);return;}
   entry.image=image;
   if(!rexArtCache.get(key)?.image)rexArtCache.set(key,entry);
   resolve(image);
   if(key===rexArtKey()){
    if(gameStarted)applyDinoArtWhenReady();
    else if(!dinoStarting){renderDinoAdoption(false);warmPreviewBodyPoses();}
   }
  };
  image.onerror=()=>{clearTimeout(timer);if(rexArtCache.get(key)===entry)rexArtCache.delete(key);resolve(null);};
  image.src=REX_ART_URL+'rex-'+key+'.webp';
 });
 return entry.promise;
}
function warmSelectedRex(){
 if(getReadyRexArt()){
  if(gameStarted)applyDinoArtWhenReady();else warmPreviewBodyPoses();
 }else void requestRexArt();
}
function rexHue(rgb){
 const [r,g,b]=rgb.map(v=>v/255),max=Math.max(r,g,b),min=Math.min(r,g,b),v=max-min;
 if(v<.002)return 0;
 const h=max===r?(g-b)/v:max===g?2+(b-r)/v:4+(r-g)/v;
 return (h/6+1)%1;
}
function rexSkinHueWeight(r,g,b){
 const span=r-b;
 if(span<29)return 0;
 return Math.max(0,Math.min(1,((g-b)/span-.275)/.115));
}
function rexDorsalPalette(variant){
 return variant==='hembra'?{rgb:[241,220,179],strength:.88}:{rgb:[170,126,93],strength:.74};
}
function shadeRexDorsal(data,width,height,{age=0,variant='macho',front=false,painted=false}={}){
 if(front||data.length!==width*height*4||width%160||height%144)return;
 const cols=width/160,count=cols*(height/144),pigment=rexDorsalPalette(variant);
 const clamp=v=>Math.max(0,Math.min(1,v));
 const fade=(a,b,x)=>{const u=clamp((x-a)/(b-a));return u*u*(3-2*u);};
 for(let f=0;f<count;f++){
  // A frontal pose exposes the chest, not the anatomical back.
  if(painted&&f>=60&&f<=69)continue;
  const sleeping=f>=32&&f<=35,seated=f>=70&&f<=73||f>=76;
  const baby=age===0,ox=(f%cols)*160,oy=Math.floor(f/cols)*144;
  const left=sleeping?28:seated?36:baby?25:22,right=sleeping?77:seated?(baby?68:96):baby?65:101;
  const from=sleeping?58:seated?73:baby?61:42,to=seated?128:119;
  for(let x=left;x<right;x++){
   let edge=from;
   while(edge<to&&data[((oy+edge)*width+ox+x)*4+3]<183)edge++;
   if(edge>=to||edge===from)continue;
   // Select just the shoulder/tail silhouette and fall off softly into the flank.
   const run=fade(left,left+13,x)*(1-fade(right-14,right,x)),depth=(baby?10:13)+(seated?2:0);
   for(let dy=0;dy<depth;dy++){
    const i=((oy+edge+dy)*width+ox+x)*4;
    if(data[i+3]<135)continue;
    const alpha=pigment.strength*run*fade(-.65,2.4,dy)*(1-fade(depth*.43,depth,dy));
    const shade=.75+.38*(.28*data[i]+.55*data[i+1]+.17*data[i+2])/255;
    for(let k=0;k<3;k++)data[i+k]+=(pigment.rgb[k]*shade-data[i+k])*alpha;
   }
  }
 }
}
function recolorRex(ctx,w,h,paint,elder=false,back=null){
 const recolor=paint.toLowerCase()!=='#f28a27';if(!recolor&&!back)return;
 const [r,g,b]=[1,3,5].map(i=>parseInt(paint.slice(i,i+2),16)),dest=rexHue([r,g,b]);
 const data=ctx.getImageData(0,0,w,h),a=data.data, vivid=elder?.87:1;
 const clamp=x=>Math.max(0,Math.min(1,x));
 if(recolor)for(let k=0;k<a.length;k+=4){
  const rr=a[k],gg=a[k+1],bb=a[k+2];
  if(a[k+3]<8||rr-gg<15||rr-bb<29||rr<=bb||gg<bb)continue;
  const d=(rr-bb)/255,l=(rr+bb)/510,h0=(gg-bb)/(rr-bb)/6;
  const m=clamp((rr-gg-13)/42)*vivid*rexSkinHueWeight(rr,gg,bb);
  if(m<=0)continue;
  const hue=(dest+(h0-.082)*.38+1)%1;
  const q=(hue*6)%6,c=d*.93,x=c*(1-Math.abs(q%2-1)),base=l-c/2;
  const cols=q<1?[c,x,0]:q<2?[x,c,0]:q<3?[0,c,x]:q<4?[0,x,c]:q<5?[x,0,c]:[c,0,x];
  a[k]=rr+(255*clamp(cols[0]+base)-rr)*m;
  a[k+1]=gg+(255*clamp(cols[1]+base)-gg)*m;
  a[k+2]=bb+(255*clamp(cols[2]+base)-bb)*m;
 }
 if(back)shadeRexDorsal(a,w,h,back);
 ctx.putImageData(data,0,0);
}
// Age-specific neck anchors for the painted 160×144 atlas. Only the head
// and upper neck are retargeted; feet, torso, tail and collision stay intact.
const REX_NECK_RIGS=[
 {x:87,y:84,minX:47,fullX:67,fullY:83,maxY:120,flat:.29},
 {x:109,y:70,minX:91,fullX:110,fullY:62,maxY:94,flat:.12},
 {x:107,y:76,minX:88,fullX:109,fullY:68,maxY:99,flat:.10},
 {x:105,y:76,minX:85,fullX:108,fullY:66,maxY:99,flat:.07}
];
function rexHeadPose(frame,rig){
 if(frame>=32&&frame<=35)return null;
 if(frame>=60&&frame<=63)return {turn:rig.flat+.025,dip:5+(frame-60)%2*2};
 if(frame>=64)return {turn:rig.flat*.55,dip:3};
 if(frame===4||frame===5)return {turn:frame===4?-.07:-.15,dip:-2};
 if(frame===58||frame===59)return {turn:frame===58?-.08:-.15,dip:-2};
 if(frame>=36&&frame<=39)return {turn:rig.flat+.015+[0,.065,.045,.02][frame-36],dip:[4,8,7,5][frame-36]};
 if(frame>=40&&frame<=43)return {turn:Math.max(.22,rig.flat)+[.055,.10,.10,.06][frame-40],dip:[8,12,12,9][frame-40]};
 if(frame===12)return {turn:rig.flat*.72,dip:0};
 return {turn:rig.flat,dip:rig===REX_NECK_RIGS[0]?2:0};
}
function retargetRexHead(ctx,w,h,cols,rows,ageId){
 const W=w*cols,H=h*rows,rig=REX_NECK_RIGS[ageId]??REX_NECK_RIGS[0];
 const pixels=ctx.getImageData(0,0,W,H),dst=pixels.data;
 if(dst.length!==W*H*4)return;
 const src=new Uint8ClampedArray(dst);
 const smooth=(v,a,b)=>{const t=Math.max(0,Math.min(1,(v-a)/(b-a)));return t*t*(3-2*t);};
 const colWeight=Array.from({length:w},(_,x)=>smooth(x,rig.minX,rig.fullX));
 const rowWeight=Array.from({length:h},(_,y)=>1-smooth(y,rig.fullY,rig.maxY));
 for(let f=0;f<Math.min(cols*rows,66);f++){
  const base=f===4?0:f===5?2:f===58||f===59?12:f>=60?[28,19,29,20,24,19][f-60]:f;
  if(cols===6&&f!==base){
   const bx=(base%cols)*w,by=Math.floor(base/cols)*h,fx=(f%cols)*w,fy=Math.floor(f/cols)*h;
   for(let y=0;y<h;y++)dst.set(src.subarray(((by+y)*W+bx)*4,((by+y)*W+bx+w)*4),((fy+y)*W+fx)*4);
  }
  const pose=rexHeadPose(f,rig);if(!pose)continue;
  const bx=(base%cols)*w,by=Math.floor(base/cols)*h,fx=(f%cols)*w,fy=Math.floor(f/cols)*h;
  for(let y=0;y<rig.maxY;y++)for(let x=rig.minX+1;x<w;x++){
   let k=colWeight[x]*rowWeight[y];if(k<.002)continue;
   let sx=x,sy=y;
   // Solve the local inverse using the source weight, not the destination
   // weight, to keep the cheeks and jaw from flattening as the neck bends.
   for(let iter=0;iter<3;iter++){
    const ang=pose.turn*k,ang2=ang*ang,cos=1-ang2*.5+ang2*ang2/24,sin=ang*(1-ang2/6);
    const shiftX=-Math.max(0,pose.turn)*15*k,dx=x-rig.x-shiftX,dy=y-rig.y-pose.dip*k;
    sx=rig.x+dx*cos+dy*sin;sy=rig.y-dx*sin+dy*cos;
    k=(k+smooth(sx,rig.minX,rig.fullX)*(1-smooth(sy,rig.fullY,rig.maxY)))*.5;
   }
   const idx=((fy+y)*W+fx+x)*4;
   if(sx<0||sx>=w-1||sy<0||sy>=h-1){dst[idx+3]=0;continue;}
   const ix=Math.floor(sx),iy=Math.floor(sy),u=sx-ix,v=sy-iy;
   const j=((by+iy)*W+bx+ix)*4,jx=j+4,jy=j+W*4,jxy=jy+4;
   const a=src[j+3]*(1-u)*(1-v),b=src[jx+3]*u*(1-v),c=src[jy+3]*(1-u)*v,d=src[jxy+3]*u*v,sum=a+b+c+d;
   dst[idx+3]=sum;
   if(sum>.5)for(let q=0;q<3;q++)dst[idx+q]=(src[j+q]*a+src[jx+q]*b+src[jy+q]*c+src[jxy+q]*d)/sum;
  }
 }
 ctx.putImageData(pixels,0,0);
}
function makeDinoTexture(scene,previewCtx=null,previewFront=false) {
 const art=typeof getReadyRexArt==='function'?getReadyRexArt():null;
 if(!art)return makeLegacyDinoTexture(scene,previewCtx);
 const w=160,h=144,age=ageInfo(),elder=age.stage==='Anciano';
 if(previewCtx){
  previewCtx.clearRect(0,0,w,h);
  previewCtx.drawImage(art,0,0,w,h,0,0,w,h);
  retargetRexHead(previewCtx,w,h,1,1,rexAgeIds[age.stage]);
  if(rexPoses)paintRexPoseRow(previewCtx,w,h,1,rexPoseRow(rexAgeIds[age.stage],sex),0,previewFront?1:0,1,0,0,sex);
  recolorRex(previewCtx,w,h,color,elder,{age:rexAgeIds[age.stage],variant:sex,front:previewFront&&!!rexPoses,painted:!!rexPoses});
  return;
 }
 const sheet=scene.textures.createCanvas('dino',w*6,h*13),ctx=sheet.getContext();
 ctx.drawImage(art,0,0);
 // Place the curled pose on top of the mattress without changing its hit box.
 const restWidth=[103,118,134,138][rexAgeIds[age.stage]??0];
 const fit=Math.min(1,142/(restWidth*age.scale*1.05));
 for(let n=32;n<=35;n++){
  const x=(n%6)*w,y=Math.floor(n/6)*h;
  ctx.clearRect(x,y,w,h);ctx.save();ctx.beginPath();ctx.rect(x,y,w,h);ctx.clip();
  ctx.drawImage(art,x,y,w,h,x+(w-w*fit)/2,y+75-132*fit,w*fit,h*fit);
  ctx.restore();
 }
 retargetRexHead(ctx,w,h,6,13,rexAgeIds[age.stage]);
 // Copy valid legacy poses if the optional art download is unavailable.
 if(!rexPoses){
  for(let n=66;n<78;n++){const src=n<70?24+(n-66):28+(n-70)%4;const x=(n%6)*w,y=Math.floor(n/6)*h;ctx.drawImage(art,(src%6)*w,Math.floor(src/6)*h,w,h,x,y,w,h);}
 }else applyRexBodyPoses(ctx,w,h,6,rexAgeIds[age.stage],sex);
 recolorRex(ctx,w*6,h*13,color,elder,{age:rexAgeIds[age.stage],variant:sex,painted:!!rexPoses});
 registerDinoFrames(scene,sheet,w,h,6,13);
 if(typeof sheet.getSourceImage==='function'){makeDinoCoat(scene,sheet,w,h,6,13,age.stage);makeDinoBodyPoses(scene,sheet);}
 scene.rexPosesApplied=!!rexPoses;scene.rexVisualKey=rexArtKey();
}
function makeLegacyDinoTexture(scene,previewCtx=null) {
  // Original 16-bit character: polygons are rasterized onto an 80×72 pixel grid.
  // Existing frame numbers, palette choice and save/age data stay compatible.
  const fw=160,fh=144,cols=6,rows=13;
  const sheet=previewCtx?null:scene.textures.createCanvas('dino',fw*cols,fh*rows);
  const ctx=previewCtx??sheet.getContext(), stage=ageInfo().stage;
  const baby=stage==='Bebé', adult=stage==='Adulto', elder=stage==='Anciano';
  const baseRgb=[1,3,5].map(i=>parseInt(color.slice(i,i+2),16));
  const mix=(rgb,target,t)=>rgb.map((v,i)=>Math.round(v+(target[i]-v)*t));
  const rgb=v=>'#'+v.map(n=>n.toString(16).padStart(2,'0')).join('');
  const tone=elder?mix(baseRgb,[146,180,157],.38):baseRgb;
  const skin=rgb(tone), highlight=rgb(mix(tone,[255,246,191],.43));
  const shadow=rgb(mix(tone,[42,30,78],.36)), outline='#23243a';
  const crest=rgb(mix(tone,[65,45,94],.42));
  const tummy=elder?'#f4e3bd':'#ffe6a3',tummyShade='#d99c67';
  let ox=0,oy=0;
  function px(x,y,w,h,fill){
    if(w<=0||h<=0)return;
    const x0=Math.max(0,x), x1=Math.min(80,x+w), y0=Math.max(0,y), y1=Math.min(72,y+h);
    if(x1<=x0||y1<=y0)return;
    ctx.fillStyle=fill;ctx.fillRect(ox+x0*2,oy+y0*2,(x1-x0)*2,(y1-y0)*2);
  }
  function poly(fill,pts){
    const first=Math.max(0,Math.floor(Math.min(...pts.map(p=>p[1]))));
    const last=Math.min(72,Math.ceil(Math.max(...pts.map(p=>p[1]))));
    for(let y=first;y<last;y++){
      const scan=y+.5,cross=[];
      for(let i=0,j=pts.length-1;i<pts.length;j=i++){
        const [ax,ay]=pts[j],[bx,by]=pts[i];
        if((ay>scan)!==(by>scan))cross.push(ax+(scan-ay)*(bx-ax)/(by-ay));
      }
      cross.sort((a,b)=>a-b);
      for(let j=0;j+1<cross.length;j+=2){
        const x=Math.ceil(cross[j]-.5);px(x,y,Math.ceil(cross[j+1]-.5)-x,1,fill);
      }
    }
  }
  function drawFrame(index,pose,step,blink){
    ox=(index%cols)*fw;oy=Math.floor(index/cols)*fh;
    const run=pose==='run',walk=pose==='walk',jump=pose==='jump',fall=pose==='fall',land=pose==='land';
    const eat=pose==='eat',drink=pose==='drink',sad=pose==='sad',happy=pose==='happy';
    const wash=pose==='wash',play=pose==='play',dance=pose==='dance',sleep=pose==='sleep';
    const cycle=Math.sin(step*Math.PI/2),stride=Math.round(Math.sin(step*Math.PI/3)*(run?8:walk?4:0));
    const bob=run?-Math.round(Math.abs(stride)/3):walk?-(step%3===1?1:0):land?2-step:play?-Math.round(Math.abs(cycle)*4):Math.round(cycle);
    const tail=Math.round(run?cycle*4:walk||wash?cycle*2:jump?4:fall?-4:cycle);
    const headSize=baby?1.13:adult?.97:elder?.96:1.04;
    const bulk=adult?4:elder?1:baby?-2:0;
    const offsetFace=(fill,points,hx,hy,k=headSize)=>poly(fill,points.map(([x,y])=>[hx+Math.round(x*k),hy+Math.round(y*k)]));
    function head(hx,hy,k=headSize){
      const shape=(fill,points)=>offsetFace(fill,points,hx,hy,k);
      const mark=(x,y,w,h,fill)=>px(hx+Math.round(x*k),hy+Math.round(y*k),Math.max(1,Math.round(w*k)),Math.max(1,Math.round(h*k)),fill);
      const mouthOpen=!sleep&&((eat&&step%2===1)||(drink&&step%2===0)||happy||play||dance);
      // A chunky snout, brow ridge and underjaw keep the face readable at phone size.
      shape(outline,[[0,8],[4,3],[8,2],[9,-1],[sex==='macho'?13:15,0],[16,3],[25,3],[29,7],[30,12],[37,13],[42,17],[42,24],[39,28],[33,29],[30,33],[14,34],[7,31],[3,26],[0,20]]);
      shape(shadow,[[2,9],[7,5],[15,4],[25,5],[28,9],[29,15],[36,15],[40,18],[40,23],[37,27],[32,27],[29,31],[14,32],[8,29],[4,25],[2,19]]);
      shape(skin,[[3,9],[8,5],[16,4],[25,5],[28,10],[28,16],[36,15],[39,18],[39,22],[34,25],[21,26],[15,29],[8,26],[4,21]]);
      shape(highlight,[[5,10],[11,6],[24,6],[27,10],[18,10],[10,11],[6,14]]);
      if(sex==='macho'){
        // Macho: angular, swept double crest and darker cheek stripes.
        const crown=adult?-5:elder?-2:-3;
        shape(outline,[[3,8],[6,0],[12,crown],[13,1],[18,crown+2],[19,4],[12,7]]);
        shape(crest,[[6,6],[8,0],[11,crown+3],[11,3],[16,crown+4],[17,4],[11,6]]);
        mark(5,19,5,2,crest);mark(8,22,4,2,crest);
      }else{
        // Hembra: rounded double crest and a pale cluster of cheek scales.
        const crown=adult?-4:elder?-2:-3;
        shape(outline,[[4,8],[4,2],[8,crown],[14,crown],[17,0],[22,0],[26,3],[26,7],[16,9]]);
        shape(crest,[[6,6],[6,3],[9,crown+2],[13,crown+2],[16,3],[21,2],[24,4],[24,6],[15,7]]);
        mark(9,crown+3,4,2,highlight);mark(7,18,3,3,tummy);mark(11,21,3,2,tummy);mark(7,23,2,2,tummy);
      }
      shape(tummy,[[20,25],[30,24],[38,23],[36,27],[31,27],[28,31],[17,32],[14,30]]);
      mark(35,17,3,2,outline);mark(34,20,3,1,highlight);
      if(sleep||blink){
        shape(outline,[[18,15],[20,15],[21,18],[24,18],[25,16],[27,16],[26,19],[24,20],[20,20],[18,18]]);
      }else{
        const y=sad?1:0;
        shape(outline,[[17,10+y],[23,9+y],[27,11+y],[28,16],[26,21],[20,22],[17,19]]);
        shape('#fff5cc',[[19,11+y],[23,11+y],[26,13+y],[26,17],[24,20],[20,20],[19,18]]);
        mark(jump?22:23,jump?12:14,3,5,elder?'#526e72':'#176d65');mark(jump?23:24,jump?13:15,2,3,outline);mark(21,12+y,2,2,'#ffffff');
        if(sad||elder)mark(17,9,7,2,shadow);
      }
      if(mouthOpen){
        shape(outline,[[25,24],[30,25],[39,23],[36,28],[30,30],[25,28]]);
        mark(29,27,5,2,'#e9877c');mark(36,24,2,2,'#fff2d6');
      }else if(!sleep){
        mark(29,25,6,1,outline);mark(35,sad?26:24,2,1,outline);
      }else mark(31,26,6,1,shadow);
      mark(15,21,4,2,elder?'#d2b69a':'#ef9a79');
      if(elder){mark(17,9,7,2,'#ede7cc');mark(12,13,3,1,'#e3e3d8');mark(14,15,3,1,'#e3e3d8');mark(27,21,3,1,shadow);mark(12,26,4,2,'#ede7cc');}
      else if(baby){mark(10,18,2,2,highlight);mark(12,16,2,2,highlight);}
      else if(sex==='hembra'){mark(13,13,2,2,tummy);mark(10,16,2,2,tummy);}
    }
    function plate(x,y,h){
      const rounded=sex==='hembra';
      const end=rounded?[[x+2,y-h],[x+5,y-h+1],[x+7,y]]:[[x+5,y-h],[x+6,y-h+1],[x+8,y]];
      poly(outline,[[x-2,y+2],[x,y-h+3],...end,[x+9,y+3]]);
      poly(crest,[[x,y+1],[x+2,y-h+3],[x+5,y-h+2],[x+7,y+1]]);
      px(x+3,y-h+3,2,2,highlight);
    }
    if(sleep){
      // A real curled body in the bed: folded back foot, tail loop and resting muzzle.
      poly(outline,[[8,54],[10,47],[16,44],[22,45],[28,39],[37,38],[47,40],[55,45],[60,53],[60,61],[55,65],[21,66],[12,63],[8,59]]);
      poly(shadow,[[10,54],[12,48],[18,46],[23,48],[28,42],[39,40],[51,44],[57,53],[58,59],[54,63],[22,64],[13,61],[10,58]]);
      poly(skin,[[21,50],[26,45],[33,42],[44,43],[51,47],[52,54],[48,59],[26,60],[20,57]]);
      poly(tummyShade,[[25,54],[42,53],[49,56],[47,61],[27,62],[24,60]]);
      px(31,58,14,4,tummy);px(40,61,7,2,highlight);
      poly(skin,[[13,47],[17,47],[20,49],[19,52],[15,54],[17,58],[27,60],[26,63],[18,63],[13,61],[11,57],[11,52]]);
      px(18,53,3,3,highlight);plate(25,45,4);plate(34,42,baby?4:6);plate(43,45,elder?4:6);
      head(40,43+Math.round(cycle*.7),.76);
      const zy=37-Math.round(Math.abs(cycle)*3);
      for(const [x,y] of [[70,zy],[75,zy-6]]){px(x,y,4,1,'#fff5cd');px(x+2,y+1,1,1,'#fff5cd');px(x+1,y+2,1,1,'#fff5cd');px(x,y+3,4,1,'#fff5cd');}
      return;
    }
    const leg=(x,forward,far)=>{
      const lift=jump?-9:fall?-3:run?-Math.max(0,forward/2):walk?-Math.max(0,forward/2):0;
      const foot=x+forward,y=Math.min(65,64+Math.round(lift)+Math.min(0,bob));
      const hip=49+bob;
      poly(outline,[[x-6,hip],[x+6,hip-1],[x+8,hip+5],[foot+5,y-7],[foot+12,y-7],[foot+14,y-4],[foot+14,y],[foot-5,y],[foot-7,y-4],[x-8,hip+6]]);
      poly(far?shadow:skin,[[x-5,hip+1],[x+5,hip],[x+6,hip+5],[foot+3,y-6],[foot+11,y-6],[foot+12,y-3],[foot+11,y-2],[foot-4,y-2],[foot-5,y-5],[x-6,hip+7]]);
      if(!far){px(foot+8,y-5,3,2,tummy);px(foot+4,y-5,2,1,highlight);}
    };
    leg(41,-stride-3,true);
    poly(outline,[[33,42+bob],[23,46+bob],[15,44+bob],[8,41+tail],[3,34+tail],[4,31+tail],[8,32+tail],[15,36+tail],[24,38+bob],[32,36+bob]]);
    poly(skin,[[31,39+bob],[23,44+bob],[15,42+bob],[9,39+tail],[5,34+tail],[7,34+tail],[15,38+tail],[24,40+bob],[31,38+bob]]);
    px(19,40+bob,4,1,highlight);
    plate(20,40+bob,baby?4:5);plate(27,36+bob,baby?6:8);plate(35,32+bob,adult?10:elder?6:7);
    poly(outline,[[27-bulk,43+bob],[31-bulk,37+bob],[40,32+bob],[48,31+bob],[55,35+bob],[58,43+bob],[58,53+bob],[53,59+bob],[41,61+bob],[31-bulk,57+bob],[26-bulk,52+bob]]);
    poly(shadow,[[29-bulk,43+bob],[34-bulk,38+bob],[41,34+bob],[48,33+bob],[53,37+bob],[56,44+bob],[56,52+bob],[51,57+bob],[41,59+bob],[32-bulk,55+bob],[28-bulk,51+bob]]);
    poly(skin,[[29-bulk,44+bob],[35-bulk,38+bob],[43,34+bob],[49,35+bob],[54,39+bob],[54,47+bob],[50,54+bob],[39,55+bob],[31-bulk,52+bob]]);
    poly(tummyShade,[[47,40+bob],[53,39+bob],[55,44+bob],[54,53+bob],[48,57+bob],[40,56+bob],[42,52+bob]]);
    poly(tummy,[[48,41+bob],[52,41+bob],[54,44+bob],[53,51+bob],[48,55+bob],[43,54+bob],[45,49+bob]]);
    px(49,45+bob,4,1,tummyShade);px(47,50+bob,5,1,tummyShade);
    px(32-bulk,42+bob,4,2,highlight);px(37,39+bob,4,2,highlight);
    px(33-bulk,47+bob,4,2,crest);px(39,44+bob,2,2,crest);if(adult||elder)px(30,50+bob,3,2,crest);
    leg(33,stride,false);
    const arm=Math.round(wash?cycle*6:play?(-5-cycle*4):jump?-4:eat?-4:0);
    poly(outline,[[46,43+bob],[50,43+bob],[53,47+bob+arm],[59,46+bob+arm],[60,50+bob+arm],[53,52+bob+arm],[48,49+bob]]);
    poly(skin,[[47,44+bob],[49,44+bob],[53,49+bob+arm],[58,48+bob+arm],[58,49+bob+arm],[53,51+bob+arm],[48,48+bob]]);
    px(57,47+bob+arm,2,1,tummy);
    const dip=drink?8+Math.round(Math.abs(cycle)*4):eat?Math.round(Math.abs(cycle)*3):sad?3:jump?-4:fall?2:0;
    head(baby?32:elder?36:35,(baby?11:elder?17:14)+bob+dip);
  }
  if(previewCtx){previewCtx.clearRect(0,0,fw,fh);drawFrame(0,'idle',0,false);if(typeof ctx.getImageData==='function'&&typeof shadeRexDorsal==='function')recolorRex(ctx,fw,fh,'#f28a27',elder,{age:rexAgeIds[stage],variant:sex});return;}
  for(let i=0;i<4;i++)drawFrame(i,'idle',i,false);
  for(let i=0;i<6;i++)drawFrame(6+i,'run',i,false);
  drawFrame(4,'jump',0,false);drawFrame(5,'jump',1,false);
  drawFrame(12,'jump',0,false);drawFrame(13,'fall',0,false);drawFrame(58,'jump',0,false);drawFrame(59,'jump',1,false);
  for(let i=0;i<6;i++)drawFrame(48+i,'walk',i,false);
  for(let i=0;i<4;i++){drawFrame(14+i,'wash',i,false);drawFrame(54+i,'play',i,false);}
  drawFrame(22,'land',0,false);drawFrame(23,'land',2,false);
  for(let i=0;i<4;i++)drawFrame(18+i,'idle',i,i===1||i===2);
  for(let i=0;i<4;i++){drawFrame(24+i,'happy',i,false);drawFrame(28+i,'sad',i,false);drawFrame(32+i,'sleep',i,true);drawFrame(36+i,'eat',i,false);drawFrame(40+i,'drink',i,false);drawFrame(44+i,'dance',i,false);}
  drawFrame(60,'sad',0,false);drawFrame(61,'sad',1,true);drawFrame(62,'sad',2,false);drawFrame(63,'sad',3,true);
  drawFrame(64,'happy',0,false);drawFrame(65,'happy',1,true);
  for(let i=0;i<4;i++){drawFrame(66+i,'happy',i,false);drawFrame(70+i,'sad',i,false);drawFrame(74+i,'sad',i,false);}
  if(typeof sheet.getSourceImage==='function')recolorRex(ctx,fw*cols,fh*rows,'#f28a27',elder,{age:rexAgeIds[stage],variant:sex});
  registerDinoFrames(scene,sheet,fw,fh,cols,rows);
  if(typeof sheet.getSourceImage==='function'){makeDinoCoat(scene,sheet,fw,fh,cols,rows,stage);makeDinoBodyPoses(scene,sheet);}
}
function makeDinoCoat(scene,sheet,w,h,cols,rows,stage){
 if(typeof sheet.getSourceImage!=='function')return;
 if(scene.textures.exists('dino-coat'))scene.textures.remove('dino-coat');
 const tex=scene.textures.createCanvas('dino-coat',w*cols,h*rows),c=tex.getContext(),small=stage==='Bebé';
 const spots=small?[[59,100,12,8],[73,84,8,5],[92,119,9,4],[101,72,5,4],[42,112,7,5]]:[[70,93,13,9],[91,82,11,7],[55,114,10,5],[112,67,6,3],[35,92,7,4]];
 for(let n=0;n<cols*rows;n++){
  const x=(n%cols)*w,y=Math.floor(n/cols)*h;
  for(const [a,b,rx,ry] of spots){
   const g=c.createRadialGradient(x+a-2,y+b-1,1,x+a,y+b,rx);g.addColorStop(0,'#61412ccb');g.addColorStop(.58,'#87633dbb');g.addColorStop(1,'#9b704300');
   c.fillStyle=g;c.beginPath();c.ellipse(x+a,y+b,rx,ry,-.27,0,Math.PI*2);c.fill();
   c.fillStyle='#63412da8';c.beginPath();c.ellipse(x+a+rx*.72,y+b-ry*.68,1.3,1.05,0,0,Math.PI*2);c.fill();
  }
  tex.add(n,0,x,y,w,h);
 }
 c.globalCompositeOperation='destination-in';c.drawImage(sheet.getSourceImage(),0,0);c.globalCompositeOperation='source-over';tex.refresh();
}
// Extra visual frames in a small separate texture. Their size and sole anchor
// match the base atlas, so body language never scales the Arcade collider.
const DINO_BODY_FRAMES=Object.freeze({
 cold:[[0,1,0,1,0,-1.2],[0,1,0,1,0,1.2],[0,1,0,1,0,-.8],[0,1,0,1,0,.8]],
 pant:[[0,1.016,-.027],[0,1.052,-.038],[1,1.003,-.045],[0,1.041,-.028]],
 sorrow:[[28,.986,.008],[29,.975,.013],[28,.969,.016],[29,.985,.008]],
 // Use the ordinary footfall sequence. Lower the head and chest around the sole,
 // rather than moving or scaling the physics sprite as it walks.
 'tired-walk':[[48,.92,-.044,.99],[49,.90,-.052,.99],[50,.915,-.046,.99],[51,.922,-.038,.99],[52,.90,-.051,.99],[53,.914,-.047,.99]],
 'tired-run':[[6,.93,-.052,.99],[7,.912,-.064,.99],[8,.923,-.061,.99],[9,.935,-.046,.99],[10,.914,-.063,.99],[11,.926,-.058,.99]],
 lean:[[66,.995,0],[66,.965,-.023],[66,.937,-.033]],
 // Direction is baked around the paws, so touch feedback never moves the collider.
 'lean-left':[[66,.995,.021],[66,.968,.060],[66,.942,.105],[66,.954,.090],[66,.976,.049],[66,.995,.014]],
 'lean-right':[[66,.995,-.021],[66,.968,-.060],[66,.942,-.105],[66,.954,-.090],[66,.976,-.049],[66,.995,-.014]],
 soften:[[0,.980,0],[1,.998,0],[0,1.014,.003]],
 wake:[[34,1,0],[35,1.012,.003],[20,.72,.035,.98,-28],[19,.84,.026,1,-17],
  [18,.92,.012,1,-7],[0,.97,.004],[0,.92,-.044,1.04],[0,.95,-.036,1.035],[1,1.015,-.012],[0,1,0]],
 'scoot-glide':[[0,.96,-.021,1,-12],[1,.977,-.027,1,-12]],
 'scoot-push':[[0,.94,-.092,1,-12],[1,.955,-.106,1,-12]],
 'scoot-brake':[[0,.91,.068,1,-12],[1,.935,.083,1,-12]]
});
const DINO_BODY_TEMPOS={cold:10,pant:8,sorrow:2,'tired-walk':8.3,'tired-run':11.1,lean:6,'lean-left':10,'lean-right':10,soften:2.5,wake:10,'scoot-glide':4,'scoot-push':6,'scoot-brake':6};
function paintDinoBodyFrame(ctx,source,index,desc,w=160,h=144){
 const [frame,squash,lean,width=1,dy=0,dx=0]=desc,x=index%6*w,y=Math.floor(index/6)*h,sole=132;
 ctx.save();ctx.beginPath();ctx.rect(x,y,w,h);ctx.clip();
 ctx.translate(x+w/2,y+sole);ctx.transform(width,0,lean,squash,dx,dy);
 ctx.drawImage(source,frame%6*w,Math.floor(frame/6)*h,w,h,-w/2,-sole,w,h);
 ctx.restore();
}
function makeDinoBodyPoses(scene,sheet){
 const w=160,h=144,cols=6,rows=Math.ceil(Object.values(DINO_BODY_FRAMES).reduce((sum,frames)=>sum+frames.length,0)/cols),base=sheet.getSourceImage();
 const coatSource=scene.textures.get('dino-coat')?.getSourceImage?.();
 for(const tex of ['dino-body','dino-body-coat'])if(scene.textures.exists(tex))scene.textures.remove(tex);
 const body=scene.textures.createCanvas('dino-body',w*cols,h*rows),coat=coatSource?scene.textures.createCanvas('dino-body-coat',w*cols,h*rows):null;
 if(!body)return;
 const bc=body.getContext(),cc=coat?.getContext();
 let index=0;
 for(const [name,frames] of Object.entries(DINO_BODY_FRAMES)){
  const start=index;
  for(const desc of frames){
   paintDinoBodyFrame(bc,base,index,desc);
   if(cc)paintDinoBodyFrame(cc,coatSource,index,desc);
   for(const tex of [body,coat])tex?.add(index,0,(index%cols)*w,Math.floor(index/cols)*h,w,h);
   index++;
  }
  const key='dino-'+name;if(scene.anims.exists(key))scene.anims.remove(key);
  scene.anims.create({key,frames:scene.anims.generateFrameNumbers('dino-body',{start,end:index-1}),frameRate:DINO_BODY_TEMPOS[name],repeat:name.startsWith('lean')||name==='wake'?0:-1});
 }
 body.refresh();coat?.refresh();
}
function wardrobeCrown(pixels,{sleep=false,front=false,fallback=false}={}){
 const xMin=front?50:sleep?52:57,xMax=sleep?136:145;
 const solid=(x,y)=>pixels[(y*160+x)*4+3]>152;
 for(let y=5;y<103;y++){
  let run=0;
  for(let x=xMin;x<xMax;x++){
   if(!solid(x,y)){run=0;continue;}
   if(++run<8)continue;
   let lo=x-7,hi=x;
   for(let xx=lo;xx>xMin&&solid(xx,y+8);xx--)lo=xx;
   for(let xx=hi;xx<xMax&&solid(xx,y+8);xx++)hi=xx;
   return {x:Math.min(xMax-13,Math.max(xMin+5,(lo+hi)*.5+(front?0:fallback?2:0))),y};
  }
 }
 return null;
}
function paintWardrobeHat(c,x,y,{sleep=false,front=false,age=0}={}){
 const u=sleep?.72:age===0?.85:1;
 c.save();c.translate(x,y);c.rotate(front?0:sleep?.13:.10);c.scale(u,u);
 const {oval,line}=shelterCanvasTools(c);
 const knit=c.createLinearGradient(-15,-10,11,13);knit.addColorStop(0,'#e5a181');knit.addColorStop(.4,'#c86760');knit.addColorStop(1,'#8e3c56');
 c.beginPath();c.moveTo(-20,10);c.bezierCurveTo(-20,-2,-13,-12,-5,-12);
 c.bezierCurveTo(8,-16,16,-7,19,6);c.lineTo(21,11);c.quadraticCurveTo(0,20,-21,14);c.closePath();
 c.fillStyle=knit;c.fill();c.strokeStyle='#6b3b4b';c.lineWidth=1.5;c.stroke();
 for(let i=-13;i<15;i+=5)line([[i*.7,-4],[i,3],[i+1,8]],'#ffe0b085',.9);
 c.beginPath();c.moveTo(-20,9);c.quadraticCurveTo(0,13,18,6);c.lineTo(20,11);
 c.quadraticCurveTo(3,19,-19,15);c.closePath();c.fillStyle='#efe4c5';c.fill();
 for(let i=-16;i<17;i+=4)line([[i,11-Math.max(0,i)*.12],[i+1,15-Math.max(0,i)*.15]],'#ba886c',.75);
 oval(-4,-13,6.9,6.6,'#733e4d');oval(-4.2,-14,5.8,5.5,'#edd3aa');oval(-6.1,-15.7,2,1.3,'#fff0cc');
 c.restore();
}
function paintWardrobeCoat(c,x,y,{sleep=false,front=false,age=0}={}){
 const u=sleep?.74:age===0?.84:1;
 c.save();c.translate(x,y);c.scale(u,sleep?u*.82:u);
 const {oval,line}=shelterCanvasTools(c);
 const fabric=c.createLinearGradient(-10,-19,23,23);fabric.addColorStop(0,'#8bbfb3');fabric.addColorStop(.44,'#4e8d84');fabric.addColorStop(1,'#234958');
 c.beginPath();c.moveTo(-22,-7);c.quadraticCurveTo(-24,-17,-7,-19);
 c.quadraticCurveTo(4,-25,19,-17);c.quadraticCurveTo(25,-3,23,13);
 c.quadraticCurveTo(8,24,-14,19);c.quadraticCurveTo(-22,16,-22,-7);c.closePath();
 c.fillStyle=fabric;c.fill();c.strokeStyle='#294453';c.lineWidth=1.8;c.stroke();
 c.save();c.clip();
 for(let j=-10;j<=14;j+=7)line([[-22,j+1],[-10,j+4],[2,j+4],[12,j+1],[24,j-1]],'#cee5cc57',1);
 c.restore();
 c.beginPath();c.moveTo(-10,-17);c.quadraticCurveTo(2,-12,16,-18);c.lineTo(20,-12);c.quadraticCurveTo(4,-6,-10,-11);c.closePath();c.fillStyle='#ead4aa';c.fill();
 const fastening=front?1:13;line([[fastening,-10],[fastening+1,16]],'#355560',2.2);
 for(const ty of [-5,3,11]){oval(fastening+1,ty,2.4,2.4,'#d7b87d');oval(fastening+.5,ty-.5,.8,.8,'#fff1c8');}
 c.restore();
}
function wardrobeTexture(scene,sheet,id){
 const w=160,h=144,cols=6,rows=13,base=sheet.getSourceImage(),key='dino-wardrobe-'+id,extra=key+'-body';
 for(const name of [key,extra])if(scene.textures.exists(name))scene.textures.remove(name);
 const tex=scene.textures.createCanvas(key,w*cols,h*rows),c=tex.getContext(),src=sheet.getContext();
 const age=rexAgeIds[ageInfo().stage]??0,painted=!!scene.rexVisualKey,madePoses=!!scene.rexPosesApplied;
 for(let n=0;n<cols*rows;n++){
  const x=n%cols*w,y=Math.floor(n/cols)*h,sleep=n>=32&&n<=35;
  const front=madePoses&&(n>=60&&n<=69);
  const crouched=madePoses&&n>=70;
  c.save();c.beginPath();c.rect(x,y,w,h);c.clip();c.translate(x,y);
  const crown=wardrobeCrown(src.getImageData(x,y,w,h).data,{sleep,front,fallback:!painted});
  if(crown){
   if(id==='wool_hat')paintWardrobeHat(c,crown.x,crown.y,{sleep,front,age});
   else{
    const tx=sleep?crown.x-29:front?crown.x:crouched?crown.x-10:painted?crown.x-23:crown.x-22;
    const ty=sleep?crown.y+15:front?crown.y+65:crouched?crown.y+62:Math.min(102,crown.y+(painted?66:76));
    paintWardrobeCoat(c,tx,ty,{sleep,front,age});
   }
  }
  c.restore();tex.add(n,0,x,y,w,h);
 }
 if(id==='winter_coat'){
  c.globalCompositeOperation='destination-in';c.drawImage(base,0,0);c.globalCompositeOperation='source-over';
 }
 tex.refresh();
 const count=Object.values(DINO_BODY_FRAMES).reduce((sum,frames)=>sum+frames.length,0);
 const body=scene.textures.createCanvas(extra,w*cols,h*Math.ceil(count/cols)),bc=body.getContext();
 let index=0;
 for(const arr of Object.values(DINO_BODY_FRAMES))for(const desc of arr){
  paintDinoBodyFrame(bc,tex.getSourceImage(),index,desc,w,h);
  body.add(index,0,(index%cols)*w,Math.floor(index/cols)*h,w,h);index++;
 }
 body.refresh();return [key,extra];
}
function updateDinoWardrobe(scene,pose){
 if(!scene)return;
 const layers=scene.wardrobeLayers??=(Object.create(null));
 for(const id of Object.keys(DINO_WARDROBE)){
  let layer=layers[id];
  const show=player?.active&&player.visible&&dinoWardrobeEquipped(id)&&pose!=='dino-wash';
  if(!show){layer?.sprite?.setVisible(false);continue;}
  const base=scene.textures.get('dino');
  if(!base?.getContext||!base?.getSourceImage)continue;
  if(!layer){
   layer=layers[id]={base:null,keys:[],sprite:scene.add.image(player.x,player.y,'__WHITE').setName('wardrobe-'+id).setVisible(false)};
  }
  if(layer.base!==base){layer.keys=wardrobeTexture(scene,base,id);layer.base=base;}
  const key=layer.keys[player.texture.key==='dino-body'?1:0];
  const frame=player.frame.name;
  if(!scene.textures.get(key).has(frame)){layer.sprite.setVisible(false);continue;}
  const sprite=layer.sprite;
  if(sprite.texture!==scene.textures.get(key))sprite.setTexture(key,frame);
  else if(sprite.frame.name!==frame)sprite.setFrame(frame);
  changeDepth(sprite,player.depth+(id==='wool_hat'?.12:.09));
  sprite.setOrigin(player.originX,player.originY).setPosition(player.x,player.y+dinoForegroundY()).setRotation(player.rotation)
   .setScale(player.scaleX,player.scaleY).setFlipX(player.flipX).setFlipY(player.flipY).setVisible(true).setAlpha(player.alpha);
 }
}

function registerDinoFrames(scene,sheet,fw,fh,cols,rows){
  for(let i=0;i<cols*rows;i++)sheet.add(i,0,(i%cols)*fw,Math.floor(i/cols)*fh,fw,fh);
  sheet.refresh();
  ['dino-idle','dino-run','dino-jump','dino-blink','dino-happy','dino-sad','dino-sleep','dino-eat','dino-drink','dino-dance','dino-walk','dino-fall','dino-land','dino-wash','dino-play','dino-look-up','dino-hunt-jump','dino-cry','dino-cry-standing','dino-sick','dino-affection','dino-hello','dino-seated','dino-sit-down'].forEach(key=>{if(scene.anims.exists(key))scene.anims.remove(key);});
  scene.anims.create({key:'dino-idle',frames:scene.anims.generateFrameNumbers('dino',{start:0,end:3}),frameRate:4,repeat:-1});
  scene.anims.create({key:'dino-run',frames:scene.anims.generateFrameNumbers('dino',{start:6,end:11}),frameRate:12,repeat:-1});
  for(const [key,start,end,frameRate,repeat] of [
    ['jump',12,12,10,0],['look-up',4,5,5,-1],['hunt-jump',58,59,9,-1],['cry',60,61,1.8,-1],['cry-standing',28,29,2.4,-1],['sick',62,63,1.6,-1],['affection',64,65,4,-1],['hello',66,69,6,-1],['seated',70,73,2,-1],['sit-down',74,77,11,0],['fall',13,13,10,0],['land',22,23,12,0],
    ['walk',48,53,9,-1],['wash',14,17,9,-1],['play',54,57,9,-1]
  ])scene.anims.create({key:'dino-'+key,frames:scene.anims.generateFrameNumbers('dino',{start,end}),frameRate,repeat});
  scene.anims.create({key:'dino-blink',frames:scene.anims.generateFrameNumbers('dino',{start:18,end:21}),frameRate:12,repeat:0});
  scene.anims.create({key:'dino-happy',frames:scene.anims.generateFrameNumbers('dino',{start:24,end:27}),frameRate:6,repeat:-1});
  scene.anims.create({key:'dino-sad',frames:scene.anims.generateFrameNumbers('dino',{start:28,end:31}),frameRate:4,repeat:-1});
  scene.anims.create({key:'dino-sleep',frames:scene.anims.generateFrameNumbers('dino',{start:32,end:35}),frameRate:3,repeat:-1});
  scene.anims.create({key:'dino-eat',frames:scene.anims.generateFrameNumbers('dino',{start:36,end:39}),frameRate:7,repeat:-1});
  scene.anims.create({key:'dino-drink',frames:scene.anims.generateFrameNumbers('dino',{start:40,end:43}),frameRate:5,repeat:-1});
  scene.anims.create({key:'dino-dance',frames:scene.anims.generateFrameNumbers('dino',{start:44,end:47}),frameRate:8,repeat:-1});
}
const NEIGHBORS=[
 {name:'Pipo',species:'Triceratops',art:0,home:325,range:[225,1150],food:410,water:865,shade:540,social:.91,curious:.38,speed:57,color:'#dca15e',accent:'#fff0c7',first:'¿Vamos al lago? Yo voy despacito, que disfruto el paseo.',play:'¡Carrera hasta el próximo árbol! Pero sin empujones, ¿eh?'},
 {name:'Luna',species:'Estegosaurio',art:1,home:2800,range:[2310,3590],food:2520,shade:3090,social:.38,curious:.56,speed:47,color:'#809bc0',accent:'#f2cfa0',first:'¿Te has fijado en cómo cambia la luz entre estas colinas?',play:'¡A ver quién encuentra una hoja tan grande como mis placas!'},
 {name:'Tito',species:'Parasaurio',art:2,home:4670,range:[4350,5190],food:4890,water:4390,shade:5030,social:.78,curious:.82,speed:77,color:'#e6ab55',accent:'#f9e4b7',first:'¡Hola! Si oyes un silbido entre los árboles, probablemente sea yo.',play:'¡Sígueme! Yo marco el ritmo.'},
 {name:'Nube',species:'Diplodocus',art:4,home:6460,range:[5550,7510],food:5880,shade:7060,social:.50,curious:.32,speed:44,color:'#b996b8',accent:'#ecd9c4',first:'Desde aquí veo las copas. Hoy el bosque está lleno de mariposas.',play:'Jugamos, pero me quedo a tu altura para no perderte de vista.'},
 {name:'Roco',species:'Anquilosaurio',art:3,home:9380,range:[8760,10460],food:9180,shade:9900,social:.30,curious:.52,speed:45,color:'#a0a875',accent:'#e9d8a4',first:'Si te gusta el sol, esta roca guarda calor hasta tarde.',play:'¡Me apunto! Parece que peso mucho, pero sé esquivar.'},
 {name:'Brisa',species:'Paquicefalosaurio',art:5,home:12650,range:[11980,13580],food:12400,shade:13110,social:.70,curious:.92,speed:74,color:'#779ecf',accent:'#f3d9b3',first:'Me encanta explorar las grutas. ¿Has visto brillar los cristales?',play:'¡Juego de exploradores! Cuenta hasta tres y salimos.'},
 {name:'Menta',species:'Paquicefalosaurio',art:5,home:500,range:[285,1060],food:600,water:870,shade:460,social:.67,curious:.94,speed:79,color:'#80b9a2',accent:'#f0e2b9',first:'¿Tú también estás explorando? Yo acabo de descubrir el lago.',play:'¡Estupendo! Pipo dice que nunca me estoy quieta.'},
 {name:'Tiza',art:8,species:'Protoceratops',shape:'frill',home:3730,range:[3400,3850],food:3780,water:3475,shade:3810,social:.82,curious:.49,speed:45,color:'#c590a0',accent:'#f2d8ab',first:'¿Ves los dibujos en las piedras de la plaza? Siempre encuentro uno nuevo.',play:'¡Pásamela bajita! Con esta gola no veo por encima de mí.',rain:'Me quedo a cubierto. Con suelo mojado los dibujos en la piedra se ven mejor.'},
 {name:'Junco',art:7,species:'Espinosaurio',shape:'sail',home:5530,range:[4360,5840],food:5250,water:4395,shade:5675,social:.60,curious:.72,speed:61,color:'#739993',accent:'#e5b263',first:'En el riachuelo reconozco a los peces por cómo se mueve el agua.',play:'¡A ver si puedes imitar mis pasos sin hacer ruido!',rain:'Con estas gotas no hay quien distinga un pez de un charco.'},
 {name:'Chispa',art:9,species:'Carnotauro',shape:'horns',home:11150,range:[10470,11810],food:10660,shade:11350,social:.75,curious:.85,speed:88,color:'#b66a52',accent:'#f3bf80',first:'Las piedras del volcán aguantan el calor hasta que se esconden las últimas luces.',play:'Dame dos pasos de ventaja. ¡Es broma, mejor te los doy yo!',rain:'Hoy las piedras resbalan; mejor guardo la carrera para luego.'}
];
const NPC_ART_URL='https://raw.githubusercontent.com/diegus1988-cell/tamagotchi-models/319d609ffb518804e13c0311fd38a51bba71235e/art/neighbors/valley-neighbors.webp';
const npcAtlases=[
 {url:NPC_ART_URL,first:0,cols:3,count:6,height:1728},
 {url:'/art/neighbors/caminos-91.webp',first:6,cols:3,count:5,height:1728}
];
let npcSpeechTimer=0,npcSpeechAt=-Infinity;
function requestNpcArt(){
 if(typeof Image!=='function')return Promise.resolve();
 return Promise.all(npcAtlases.map(pack=>{
  if(pack.image)return pack.image;
  if(pack.promise)return pack.promise;
  const pending=new Promise(resolve=>{
   const img=new Image();img.crossOrigin='anonymous';img.decoding='async';
   const finish=value=>{
    clearTimeout(timer);img.onload=null;img.onerror=null;
    if(value){
     pack.image=value;
     if(sceneRef?.sys?.isActive?.())sceneRef.npcArtWaiting=true;
    }
    resolve(value);
   };
   const timer=setTimeout(()=>finish(null),5500);
   img.onerror=()=>finish(null);
   img.onload=()=>finish(img.naturalWidth===768&&img.naturalHeight===pack.height?img:null);
   img.src=pack.url;
  });
  // Release failed requests so a later network recovery can retry only missing packs.
  pack.promise=pending;
  void pending.then(()=>{if(pack.promise===pending)pack.promise=null;});
  return pending;
 }));
}
const npcGroups={idle:[0,1,2],walk:[3,4,5,6,7,8],graze:[9,10,11],sleep:[12,13],talk:[14,15]};
function npcArtKey(scene,id){const key='neighbor-art-'+id;return Number.isInteger(id)&&scene.textures.exists(key)?key:null;}
function installNpcArt(scene){
 const w=128,h=108;
 for(const pack of npcAtlases){
  if(!pack.image)continue;
  for(let i=0;i<pack.count;i++){
   const key='neighbor-art-'+(pack.first+i);
   if(scene.textures.exists(key))continue;
   const atlas=scene.textures.createCanvas(key,w*4,h*4),ctx=atlas.getContext();
   for(let n=0;n<16;n++){
    const sx=(i%pack.cols)*w*2+(n%2)*w,sy=Math.floor(i/pack.cols)*h*8+Math.floor(n/2)*h;
    const x=(n%4)*w,y=Math.floor(n/4)*h;
    ctx.drawImage(pack.image,sx,sy,w,h,x,y,w,h);atlas.add(n,0,x,y,w,h);
   }
   atlas.refresh();
   for(const [name,ids] of Object.entries(npcGroups))if(!scene.anims.exists(key+'-'+name))
    scene.anims.create({key:key+'-'+name,frames:ids.map(frame=>({key,frame})),frameRate:name==='walk'?9:name==='sleep'?2:name==='graze'?6:4,repeat:-1});
  }
 }
 scene.npcArtWaiting=false;
 for(const n of npcs)applyNpcArt(scene,n);
 for(const path of Object.values(scene.streetSides??{}))for(const n of path.houses)if(n.local)applyNpcArt(scene,n,true);
}
function applyNpcArt(scene,n,street=false){
 const key=npcArtKey(scene,n.art);
 if(!key||!n.obj?.active||n.obj.texture.key===key)return;
 const old=street?n.spriteKey:n.key;
 const pose=n.obj.anims.currentAnim?.key?.slice(old.length+1)||'idle';
 if(street)n.spriteKey=key;else n.key=key;
 n.obj.setTexture(key,0);
 if(street)n.obj.setY(GROUND_Y-47-NPC_REAR_LANE);
 else n.obj.body?.setSize(48,63).setOffset(40,39);
 n.obj.anims.play(key+'-'+(Object.hasOwn(npcGroups,pose)?pose:'idle'),true);
}
function chooseNeighborPlan(n,world,rng=Math.random){
 const bound=x=>Math.max(n.range[0],Math.min(n.range[1],x));
 const plan=(kind,x)=>({kind,target:bound(x)});
 if(world.wet)return plan('shelter',n.shade);
 if(n.energy<.29||world.dark&&n.curious<.7)return plan('rest',n.shade);
 if(n.water!=null&&n.thirst>.61)return plan('drink',n.water);
 if(n.hunger>.62)return plan('graze',n.food);
 const rounds=Number(n.sharedGame?.[1])||0;
 const familiarity=Math.min(.29,rounds*.1);
 if(world.playerX!=null&&n.social+familiarity>.59&&Math.abs(world.playerX-n.x)<172&&world.now>=n.canApproach&&world.now>=(n.noPrankUntil??0)){
  const to=world.playerX+(n.x>world.playerX?74:-74);
  if(to>=n.range[0]&&to<=n.range[1])return plan('hello',to);
 }
 const peer=world.neighbors.find(other=>other!==n&&other.x>n.range[0]&&other.x<n.range[1]&&Math.abs(other.x-n.x)<260);
 if(peer&&n.social>.6&&rng()<.35)return plan('social',peer.x+(n.x>peer.x?80:-80));
 if(rng()<.22)return plan('idle',n.x);
 return plan('explore',n.home+(rng()-.5)*(n.range[1]-n.range[0])*(.55+n.curious*.45));
}
function updateNeighbor(n,world){
 const now=world.now;
 if(n.joinedGame){n.x=n.obj.x;return;}
 if(now>=n.nextThink){
  const elapsed=Math.min(1.4,Math.max(0,(now-n.lastThink)/1000));
  n.nextThink=now+350;n.lastThink=now;n.x=n.obj.x;
  if(n.arrived){
   n.energy=Math.min(1,n.energy+elapsed*(n.intent==='rest'?.043:.009));
   if(n.intent==='drink')n.thirst=Math.max(.12,n.thirst-elapsed*.105);
   if(n.intent==='graze')n.hunger=Math.max(.16,n.hunger-elapsed*.085);
  }else n.energy=Math.max(.16,n.energy-elapsed*(.007+n.curious*.004));
  n.thirst=Math.min(1,n.thirst+elapsed*.004);
  n.hunger=Math.min(1,n.hunger+elapsed*.0034);
  n.fun=(n.fun??.55)+(.55-(n.fun??.55))*Math.min(.03,elapsed*.025);
  if(now>=n.replanAt||world.wet&&n.intent!=='shelter'){
   const next=chooseNeighborPlan(n,world);
   n.intent=next.kind;n.target=next.target;n.arrived=false;n.replanAt=now+31000;
   if(next.kind==='hello')n.canApproach=now+21000;
  }
  if(Math.abs(n.target-n.x)<35){
   if(!n.arrived){n.arrived=true;n.replanAt=now+({rest:12500,shelter:9700,graze:6800,drink:6000,hello:5100,social:5700,idle:4000,explore:3200}[n.intent]||3300);}
   n.obj.setVelocityX(0);
   if(world.playerX!=null&&now<n.talkUntil)n.obj.setFlipX(world.playerX<n.x);
  }else{
   const dir=n.target<n.x?-1:1;
   n.obj.setFlipX(dir<0);n.obj.setVelocityX(dir*n.speed*(world.dark?.83:1));
  }
  let pose=!n.arrived?'walk':now<n.talkUntil?'talk':n.intent==='rest'||n.intent==='shelter'?'sleep':n.intent==='graze'||n.intent==='drink'?'graze':'idle';
  if(n.art==null? !n.shape : !n.key.startsWith('neighbor-art-')){if(pose!=='walk')pose='idle';}
  const animation=n.key+'-'+pose;if(n.obj.anims.currentAnim?.key!==animation)n.obj.anims.play(animation,true);
 }
}
function neighborSpeech(n,kind,wet,dark){
 if(kind==='play')return n.play;
 if(kind==='gameWin')return '¡Qué bien lo he pasado contigo!';
 if(kind==='muck')return '¡Qué asco! La próxima vez, pásame la pelota.';
 if(kind==='tease')return 'Eso no me hace gracia. ¿Jugamos a otra cosa?';
 if(kind==='boundary')return 'Dame un momento, por favor.';
 if(kind==='first')return n.first;
 if(wet)return n.rain??'Me quedo un rato a cubierto. Con tanta lluvia no hay prisa.';
 if(n.intent==='drink')return n.name==='Pipo'?'El agua del lago está fresquita. ¿Te quedas un rato?':'Me hacía falta una pausa para beber.';
 if(n.intent==='rest'||dark)return n.name==='Brisa'?'De noche se ven mejor los cristales. Si vas, camina despacio.':'Cuando baja la luz, me gusta parar un rato y escuchar.';
 if(n.intent==='graze')return n.name==='Nube'?'Las hojas tiernas están arriba. Te aparto una rama si quieres.':'Estoy merendando. Luego podemos dar una vuelta.';
 if((n.fun??.55)>.72)return '¡Me he quedado con ganas de otra ronda!';
 if(n.intent==='social'||n.intent==='hello')return '¡Qué bien encontrarte! ¿Andamos juntos un trecho?';
 return [n.first,'¡Otra vez por aquí! '+(n.name==='Roco'?'Yo me quedo un poco más al sol.':'Me hacía ilusión volver a verte.'),n.play][n.encounters%3];
}
const NEIGHBOR_SHARED_LINES={
 Pipo:['¡Hola, {pet}! Todavía me acuerdo de cómo nos pasamos la pelota.','¡Hola, {pet}! Me reí mucho intentando copiar tus saltos.'],
 Luna:['¡{pet}! Aún me acuerdo de aquella partida de pelota entre las colinas.','¡{pet}! Nuestros saltos entre las colinas me hicieron reír.'],
 Tito:['¡{pet}! La próxima vez que juguemos a la pelota, yo marco el ritmo.','¡{pet}! ¿Te acuerdas de nuestros saltos? ¡Ya casi me sé tu ritmo!'],
 Nube:['¡{pet}! La pelota se veía pequeñita desde arriba. Me gustó jugar contigo.','¡{pet}! Todavía me río de lo bien que copiabas mis saltos.'],
 Roco:['¡{pet}! No creas que me he olvidado de aquella ronda de pelota.','¡{pet}! Parece que peso mucho, pero me gustó jugar a los saltos contigo.'],
 Brisa:['¡{pet}! Me acuerdo de nuestra partida de pelota. ¡Vaya exploradores!','¡{pet}! Aquellos saltos parecían un juego de exploradores.'],
 Menta:['¡{pet}! Aún tengo ganas de correr detrás de aquella pelota contigo.','¡{pet}! ¡Me quedé con ganas de otra ronda de saltos!'],
 Tiza:['¡{pet}! Aún veo la marca de nuestro último pase en la plaza.','¡{pet}! Aún practico aquel último salto que me enseñaste.'],
 Junco:['¡{pet}! Menos mal que no se nos fue la pelota río abajo.','¡{pet}! Aquellos saltos hicieron más ruido que el riachuelo entero.'],
 Chispa:['¡{pet}! En la próxima partida no te doy dos pasos de ventaja.','¡{pet}! Tus saltos sí que son de carnotauro.']
};
function sharedNeighborSpeech(n,kind){
 const game=n.sharedGame?.[0],lines=NEIGHBOR_SHARED_LINES[n.name];
 if(!lines||!game||(kind!=='greet'&&(kind!=='near'||n.sharedGreetingShown)))return null;
 return lines[game==='b'?0:1];
}
function speakNeighbor(n,kind,now=sceneRef?.time?.now??0){
 if(!n||homeInside||kind==='near'&&(now<npcSpeechAt+5500||now<n.canSpeak))return false;
 const card=$('#neighborLine'),speaker=$('#neighborSpeaker'),words=$('#neighborWords');if(!card||!speaker||!words)return false;
 const dark=worldSceneLight?.isDay===false;
 const wet=(localWeather?.precipitation??0)>0;
 let memory={};try{memory=JSON.parse(localStorage.getItem('dinomundo-neighbors-v1')||'{}')||{};}catch(_){}
 const remembered=Number(memory[n.name])||0;
 n.encounters=remembered;n.talkUntil=now+2300;n.canSpeak=now+23000;npcSpeechAt=now;
 if(n.arrived&&player)n.obj.setFlipX(player.x<n.obj.x);
 delete card.dataset.street;
 speaker.textContent=n.name+':';
 const shared=now>=(n.noPrankUntil??0)?valleyNeighborLine(n,kind,{wet,dark})||(!wet?sharedNeighborSpeech(n,kind):null):null;
 if(shared){n.sharedGreetingShown=true;words.textContent=shared.replace('{pet}',()=>petName);}
 else words.textContent=neighborSpeech(n,kind==='near'&&!remembered?'first':kind,wet,dark);
 card.hidden=false;
 memory[n.name]=Math.min(999,remembered+1);try{localStorage.setItem('dinomundo-neighbors-v1',JSON.stringify(memory));}catch(_){}
 clearTimeout(npcSpeechTimer);npcSpeechTimer=setTimeout(()=>{card.hidden=true;},7200);
 return true;
}
function makeNewNeighborTexture(scene,key,{shape,color,accent}){
 // Model the same warm highlights, cool occlusion and local markings as the painted valley sprites.
 const w=104,h=100,tex=scene.textures.createCanvas(key,w*4,h*4),c=tex.getContext(),ink='#46382e';
 const {oval,poly,line}=shelterCanvasTools(c);
 const contour=(pts,fill)=>{poly(pts,ink);c.save();const mx=pts.reduce((a,p)=>a+p[0],0)/pts.length,my=pts.reduce((a,p)=>a+p[1],0)/pts.length;c.translate(mx,my);c.scale(.88,.87);c.translate(-mx,-my);poly(pts,fill);c.restore();};
 const frill=shape==='frill',sail=shape==='sail';
 const shade=(x,y,radius,base=color)=>{const g=c.createRadialGradient(x-6,y-9,1,x,y,radius);
  g.addColorStop(0,accent);g.addColorStop(.48,base);g.addColorStop(.84,base);g.addColorStop(1,'#4a4346');return g;};
 const poses={idle:[0,1,2],walk:[3,4,5,6,7,8],graze:[9,10,11],sleep:[12,13],talk:[14,15]};
 for(let f=0;f<16;f++){
  const walk=f>=3&&f<=8,food=f>=9&&f<=11,sleep=f===12||f===13,talk=f>=14;
  const stride=walk?Math.sin((f-3)*Math.PI/3)*8:0,bob=walk?Math.abs(stride)*.3:sleep?10:Math.sin(f*1.6);
  const x=f%4*w,y=Math.floor(f/4)*h;
  c.save();c.beginPath();c.rect(x,y,w,h);c.clip();c.translate(x,y);
  const bodyY=(frill?67:sail?61:54)+bob;
  const headY=(frill?55:sail?50:34)+bob+(food?15:0)+(sleep?8:0);
  const headX=frill?78:sail?76:79;
  const leg=(x0,x1,far=false)=>{const end=sleep?Math.min(89,x1+7):x1;
   line([[x0,bodyY+5],[x0-1,74+(sleep?9:0)],[end,88]],ink,frill?10:12);
   line([[x0,bodyY+6],[x0-1,73+(sleep?9:0)],[end,87]],far?color:shade(x0,bodyY+14,21),frill?6:8);
   line([[x0+1,bodyY+9],[x0-1,75+(sleep?7:0)],[end+1,86]],far?'#58454b75':'#ffe6b878',1.25);
   oval(end+3,90,frill?6:8,3,ink);oval(end+5,89,2,1.35,accent);
  };
  if(frill||sail)leg(68,69-stride,true);
  leg(48,46+stride,true);
  c.save();c.translate(0,bodyY);
  contour([[39,2],[21,12],[12,7],[3,frill?-1:-16],[15,frill?1:-5],[26,1],[43,-13]],color);
  if(sail){
   contour([[24,-4],[33,-16],[39,-31],[47,-45],[56,-47],[65,-41],[71,-26],[73,-5]],accent);
   for(let i=0;i<5;i++)line([[38+i*6,-15],[39+i*5,-27-Math.sin(i*.65)*13]],'#f6d5aa80',1.25);
  }
  oval(54,0,frill?30:28,frill?21:23,ink);oval(54,-1,frill?29:27,frill?20:22,shade(53,-4,30));
  const belly=c.createLinearGradient(0,0,0,20);belly.addColorStop(0,'#ffe8b66b');belly.addColorStop(.58,accent);belly.addColorStop(1,color);
  oval(60,8,frill?17:15,10,belly);
  for(let i=0;i<9;i++){
   const x=35+(i*11)%34,y=-12+(i*13)%16;
   oval(x,y,1.2+i%3*.45,1.1,i%3?'#fff0c270':'#3e41475c');
  }
  line([[36,-10],[49,-15],[60,-15],[67,-12]],'#ffefbb65',1.6);
  c.restore();
  leg(61,62-stride);
  if(frill||sail)leg(76,75+stride);
  else line([[70,bodyY-2],[78,bodyY+3],[76,bodyY+7]],ink,4);
  contour([[62,bodyY-10],[headX-10,headY],[headX+1,headY+1],[79,bodyY+12]],color);
  c.save();c.translate(headX,headY);
  if(frill){
   oval(-7,-3,15,20,ink);oval(-6,-3,13,18,shade(-7,-5,20));
   line([[-16,-12],[-12,-18],[-7,-20]],'#ffebbd91',1.2);
   for(let j=0;j<4;j++)oval(-13+j*3,-11+j*j*.85,2.1,2.35,color);
  }else if(!sail){
   contour([[-10,-9],[-8,-24],[-1,-13],[5,-11],[13,-21],[13,-7]],accent);
  }
  oval(-1,0,sail?16:15,sail?12:14,ink);oval(0,-1,sail?14:13,sail?10:12,shade(-2,-3,18));
  oval(sail?15:12,6,sail?12:9,sail?6:8,ink);oval(sail?15:12,5,sail?10:7,sail?4:6,accent);
  oval(sail?22:16,3,1.3,1.15,ink);
  if(sleep||f===2)line([[-1,-4],[3,-2],[7,-5]],ink,1.6);
  else{oval(3,-4,4.2,4.8,'#fff4cf');oval(4.5,-4,2.6,3,ink);oval(5.1,-5.1,.9,.9,'#fff');}
  oval(-4,5,3.8,2,'#ee908580');
  oval(-9,1,1.35,.8,'#fff1c87d');oval(-7,3,1,.7,'#fff1c87d');
  if(talk&&f===15)oval(11,10,4,2,ink);else line([[7,9],[12,10],[16,8]],ink,1.15);
  c.restore();c.restore();tex.add(f,0,x,y,w,h);
 }
 tex.refresh();
 for(const [pose,ids] of Object.entries(poses))scene.anims.create({key:key+'-'+pose,frames:ids.map(frame=>({key,frame})),frameRate:pose==='walk'?8:pose==='sleep'?2:4,repeat:-1});
}

function makeNpcTexture(scene,key,baseColor,accentColor){
 const fw=104,fh=100,frames=4,canvas=scene.textures.createCanvas(key,fw*frames,fh),ctx=canvas.getContext();
 for(let f=0;f<frames;f++){
  const ox=f*fw,bob=Math.sin(f*Math.PI/2)*1.5;ctx.save();ctx.translate(ox,bob);
  ctx.lineCap='round';ctx.lineJoin='round';
  // tail with shaded outline
  ctx.strokeStyle='#38513f';ctx.lineWidth=13;ctx.beginPath();ctx.moveTo(40,66);ctx.quadraticCurveTo(18,72,8,51);ctx.stroke();
  ctx.strokeStyle=baseColor;ctx.lineWidth=9;ctx.beginPath();ctx.moveTo(40,64);ctx.quadraticCurveTo(18,69,9,51);ctx.stroke();
  // legs and feet
  ctx.fillStyle='#38513f';ctx.beginPath();ctx.roundRect(39,68,13,24,5);ctx.roundRect(65,68,13,24,5);ctx.fill();
  ctx.fillStyle=baseColor;ctx.beginPath();ctx.roundRect(41,67,9,22,4);ctx.roundRect(67,67,9,22,4);ctx.fill();
  ctx.fillStyle='#263e31';ctx.beginPath();ctx.ellipse(47,91,10,4,0,0,7);ctx.ellipse(73,91,10,4,0,0,7);ctx.fill();
  // torso and belly
  ctx.fillStyle='#38513f';ctx.beginPath();ctx.ellipse(59,63,29,23,0,0,7);ctx.fill();
  ctx.fillStyle=baseColor;ctx.beginPath();ctx.ellipse(59,60,27,21,0,0,7);ctx.fill();
  ctx.fillStyle=accentColor;ctx.beginPath();ctx.ellipse(64,67,15,12,0,0,7);ctx.fill();
  // neck, head and muzzle
  ctx.fillStyle=baseColor;ctx.beginPath();ctx.moveTo(67,53);ctx.quadraticCurveTo(71,32,76,27);ctx.lineTo(91,31);ctx.quadraticCurveTo(83,49,85,62);ctx.closePath();ctx.fill();
  ctx.fillStyle='#38513f';ctx.beginPath();ctx.ellipse(79,29,22,17,-.1,0,7);ctx.fill();
  ctx.fillStyle=baseColor;ctx.beginPath();ctx.ellipse(79,27,20,15,-.1,0,7);ctx.fill();
  ctx.fillStyle=accentColor;ctx.beginPath();ctx.ellipse(91,34,12,7,.1,0,7);ctx.fill();
  // individual crest and friendly face
  ctx.fillStyle='#38513f';ctx.beginPath();ctx.moveTo(65,18);ctx.lineTo(72,3);ctx.lineTo(79,18);ctx.lineTo(87,5);ctx.lineTo(91,21);ctx.closePath();ctx.fill();
  ctx.fillStyle=accentColor;ctx.beginPath();ctx.moveTo(71,17);ctx.lineTo(74,8);ctx.lineTo(80,18);ctx.lineTo(86,10);ctx.lineTo(89,20);ctx.closePath();ctx.fill();
  ctx.fillStyle='#fff';ctx.beginPath();ctx.ellipse(85,24,5,6,0,0,7);ctx.fill();
  ctx.fillStyle='#20372b';ctx.beginPath();ctx.arc(87,24,2.4,0,7);ctx.fill();
  ctx.beginPath();ctx.arc(99,33,1.5,0,7);ctx.fill();
  ctx.strokeStyle='#294536';ctx.lineWidth=1.5;ctx.beginPath();ctx.moveTo(88,41);ctx.quadraticCurveTo(94,44,99,40);ctx.stroke();
  ctx.fillStyle='rgba(255,160,150,.6)';ctx.beginPath();ctx.arc(76,38,4,0,7);ctx.fill();
  // arm and decorative markings
  ctx.strokeStyle='#38513f';ctx.lineWidth=6;ctx.beginPath();ctx.moveTo(68,56);ctx.quadraticCurveTo(80,60,78,69);ctx.stroke();
  ctx.strokeStyle=baseColor;ctx.lineWidth=3.5;ctx.beginPath();ctx.moveTo(68,55);ctx.quadraticCurveTo(79,59,77,67);ctx.stroke();
  ctx.restore();
 }
 for(let i=0;i<frames;i++)canvas.add(i,0,i*fw,0,fw,fh);canvas.refresh();
 scene.anims.create({key:key+'-idle',frames:scene.anims.generateFrameNumbers(key,{start:0,end:3}),frameRate:3,repeat:-1});scene.anims.create({key:key+'-walk',frames:scene.anims.generateFrameNumbers(key,{start:0,end:3}),frameRate:8,repeat:-1});
}
function paintTrailPickup(scene,key,w,h,draw){
 const tex=scene.textures.createCanvas(key,w,h),c=tex.getContext(),{oval,poly,line,fade}=shelterCanvasTools(c);
 oval(w/2,h-4,w*.42,3,'#302b2490');draw(c,oval,poly,line,fade);tex.refresh();
}
function makeGemTexture(scene){
 paintTrailPickup(scene,'gem',38,35,(c,oval,poly,line,fade)=>{
  poly([[7,27],[9,16],[13,13],[15,7],[24,3],[32,11],[31,22],[34,27],[25,32],[12,31]],fade('#83cfc7','#334855',35));
  poly([[15,7],[24,3],[22,22],[16,27],[11,19]],'#70c3c0');
  poly([[24,3],[32,11],[23,15]],'#cef3db');
  poly([[23,15],[32,11],[30,25],[21,29]],'#448894');
  poly([[7,27],[12,18],[17,30],[12,31]],'#6aa5a0');
  line([[15,9],[17,16],[16,24]],'#e4f7da99',1.25);
 });
}
function makeAppleTexture(scene){
 paintTrailPickup(scene,'apple',38,34,(c,oval,poly,line)=>{
  const skin=c.createRadialGradient(13,13,1,18,18,19);
  skin.addColorStop(0,'#e6f491');skin.addColorStop(.38,'#b7d85a');skin.addColorStop(.72,'#78a347');skin.addColorStop(1,'#426537');
  c.beginPath();c.moveTo(19,12);
  c.bezierCurveTo(13,7,6,9,5,16);c.bezierCurveTo(4,22,10,30,14,30);
  c.bezierCurveTo(16,30,17,28,19,28);c.bezierCurveTo(21,28,22,30,24,30);
  c.bezierCurveTo(28,30,34,21,33,16);c.bezierCurveTo(32,9,26,7,19,12);c.closePath();
  c.fillStyle=skin;c.fill();c.strokeStyle='#405d2f';c.lineWidth=1;c.stroke();
  line([[19,12],[18,8],[20,4]],'#594021',2);
  poly([[19,8],[24,3],[32,3],[28,8],[23,9]],'#518941');
  line([[20,8],[28,4]],'#d1e986',.8);
  oval(12,16,3.8,2.1,'#f8ffcf8c');
 });
}
function makeGround(scene){
 const g=scene.make.graphics({x:0,y:0,add:false});g.fillStyle(0x75b86d,1);g.fillRect(0,0,WORLD_W,80);
 g.fillStyle(0xd1b77c,1);g.fillRect(0,18,WORLD_W,9);g.generateTexture('ground',WORLD_W,80);g.destroy();
}
const shelterTones={
 forest:{wall:'#c8ae7d',shade:'#927750',roof:'#527461',panel:'#d2bc95',line:'#385346',glow:'#d6e5ad'},
 sand:{wall:'#ddba86',shade:'#ab7a59',roof:'#aa664d',panel:'#dfc29b',line:'#684737',glow:'#ffeeae'},
 moon:{wall:'#a6afb4',shade:'#727585',roof:'#52647c',panel:'#bec7cb',line:'#374556',glow:'#d9eff1'}
};
function shelterCanvasTools(c){
 const curve=(x,y,w,h,r,fill)=>{c.fillStyle=fill;c.beginPath();c.roundRect(x,y,w,h,r);c.fill();};
 const poly=(coords,fill)=>{c.fillStyle=fill;c.beginPath();coords.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.fill();};
 const oval=(x,y,a,b,fill)=>{c.fillStyle=fill;c.beginPath();c.ellipse(x,y,a,b,0,0,Math.PI*2);c.fill();};
 const line=(coords,ink,w)=>{c.strokeStyle=ink;c.lineWidth=w;c.lineCap='round';c.beginPath();coords.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.stroke();};
 const fade=(a,b,h)=>{const g=c.createLinearGradient(0,0,0,h);g.addColorStop(0,a);g.addColorStop(1,b);return g;};
 const shine=(x,y,r,a,b='#fff0')=>{const g=c.createRadialGradient(x,y,0,x,y,r);g.addColorStop(0,a);g.addColorStop(1,b);return g;};
 return {curve,poly,oval,line,fade,shine};
}
function paintLuxuryShelterOutside(c,look,p,window){
 const {curve,poly,oval,line,fade,shine}=shelterCanvasTools(c);
 const gate=(x,y,w,h,body,trim)=>{
  const radius=look.entry==='square'?4:Math.min(18,w*.30);
  curve(x,y,w,h,radius,trim);curve(x+4,y+4,w-8,h-8,Math.max(1,radius-3),body);
  line([[x+w/2,y+7],[x+w/2,y+h-5]],trim,2);
  for(const a of [-4,4])oval(x+w/2+a,y+h*.63,1.3,1.3,p.glow);
  curve(x-6,y+h-3,w+12,7,3,p.panel);
 };
 if(look.type==='palace'){
  const ice='#a5d9d3',dark=p.line,prism=(x,y,w,h)=>{
   poly([[x,y-h],[x+w,y-h*.33],[x+w*.82,y],[x-w*.82,y],[x-w,y-h*.33]],dark);
   poly([[x,y-h+5],[x+w-4,y-h*.34],[x+w*.74,y-4],[x-w*.74,y-4],[x-w+4,y-h*.34]],fade(ice,p.roof,218));
   poly([[x,y-h+5],[x+w-4,y-h*.34],[x+w*.74,y-4],[x-5,y-4]],'#a1d9e03d');
   poly([[x,y-h+5],[x-w+4,y-h*.34],[x-4,y-h*.32],[x-5,y-4]],'#f5ffe78a');
   line([[x-w+4,y-h*.34],[x-4,y-h*.32],[x+w-4,y-h*.34]],'#d6f5e080',1.8);
   line([[x,y-h+5],[x-4,y-h*.32],[x-5,y-4]],'#cfefe3b6',1.7);
  };
  prism(170,200,70,153);prism(82,222,39,131);prism(256,222,39,126);
  curve(66,164,209,64,5,fade(p.panel,ice,215));
  for(let i=0;i<5;i++)line([[75,174+i*10],[265,174+i*10]],'#527d7d71',1.3);
  for(const x of [88,230]){
   oval(x+14,187,39,39,shine(x+14,187,39,'#fff5b66e'));
   curve(x,173,29,39,13,dark);curve(x+3,176,23,33,10,p.glow);
   line([[x+14,178],[x+14,207]],dark,1.6);line([[x+4,191],[x+25,191]],dark,1.7);
  }
  gate(128,160,84,66,p.roof,dark);
  curve(115,227,110,5,2,'#acded4');curve(105,233,130,5,2,p.panel);
  for(const [x,y] of [[167,52],[267,131],[74,115]]){poly([[x,y-8],[x+2,y-2],[x+8,y],[x+2,y+2],[x,y+8],[x-2,y+2],[x-8,y],[x-2,y-2]],'#f5fff3');}
 }else{
  const roof=(x,y,w)=>{poly([[x,y+27],[x+w*.5,y],[x+w,y+26],[x+w-6,y+36],[x+w*.5,y+11],[x+8,y+36]],fade(p.roof,p.line,170));line([[x+8,y+24],[x+w*.5,y+3],[x+w-8,y+25]],'#ffe0b459',2);};
  curve(59,137,222,87,9,fade(p.panel,p.shade,230));
  curve(98,104,144,72,8,fade(p.panel,p.wall,190));
  roof(88,74,164);roof(45,111,250);
  curve(70,166,200,49,9,p.shade);
  for(const x of [76,113,218,252]){curve(x,157,7,66,2,p.panel);line([[x+2,160],[x+2,218]],'#fff0d380',1.5);}
  c.save();c.translate(36,38);c.scale(.79,.76);window(79,170);window(222,170);c.restore();
  gate(138,158,64,66,p.roof,p.line);
  for(const x of [101,237])for(let i=0;i<3;i++)line([[x-10+i*8,155],[x-10+i*8,170]],p.glow,2);
  oval(167,237,80,13,'#416c66');oval(167,234,76,10,'#98d4c6');
  for(const [x,y,d] of [[117,234,21],[149,231,20],[184,236,29],[204,232,16]])line([[x,y],[x+d,y]],'#ddfff0bd',1.4);
  for(const [x,y] of [[141,230],[169,225],[200,229]]){
   c.save();c.strokeStyle='#f7fff0a0';c.lineWidth=2;c.lineCap='round';c.beginPath();c.moveTo(x,y);c.bezierCurveTo(x-12,y-8,x+11,y-13,x-2,y-23);c.stroke();c.restore();
  }
 }
}
function paintLuxuryShelterWall(c,type,p,{curve,poly,oval,line,fade,shine}){
 if(type==='palace'){
  c.fillStyle=fade(p.panel,p.roof,268);c.fillRect(0,0,660,261);
  for(let x=-28;x<660;x+=77){
   poly([[x,0],[x+78,0],[x+64,150],[x+38,184],[x+11,145]],'#daffed36');
   poly([[x+4,3],[x+40,76],[x+10,142]],'#f0fff072');
   line([[x+2,8],[x+39,79],[x+66,132],[x+43,182]],'#f8ffe9a1',1.5);
  }
  for(const x of [23,317,616]){
   curve(x,0,19,261,3,p.line);curve(x+2,0,6,261,2,'#aad8ca');
   curve(x-4,238,28,14,3,p.shade);line([[x+3,237],[x+3,244]],p.glow,2);
  }
  const lamp=(x)=>{
   line([[x,0],[x,70]],p.line,2);oval(x,85,29,29,shine(x,85,28,'#f8fac779'));
   poly([[x,69],[x+12,82],[x,100],[x-12,82]],'#a8e8d4');poly([[x,71],[x+5,82],[x,97],[x-7,83]],'#f6fff4');
  };lamp(236);lamp(418);
 }else{
  c.fillStyle=fade(p.panel,p.shade,261);c.fillRect(0,0,660,261);
  for(const x of [28,305,608]){
   curve(x,4,36,255,9,p.shade);curve(x+4,8,9,242,5,p.wall);
   curve(x-3,242,42,12,4,p.panel);
  }
  for(let y=169;y<251;y+=14){
   line([[0,y],[660,y]],'#735d4d69',1.2);
   for(let x=y%3*15;x<660;x+=56)line([[x,y],[x,y+13]],'#735d4d4a',1.1);
  }
  for(const x of [213,398]){
   curve(x,64,50,80,9,p.shade);curve(x+4,68,42,72,7,p.wall);
   for(let i=0;i<3;i++){for(let j=0;j<4;j++)poly([[x+12+i*13,75+j*16],[x+17+i*13,81+j*16],[x+12+i*13,87+j*16],[x+7+i*13,81+j*16]],(i+j)%2?p.roof:'#a3c6b0');}
  }
  line([[0,161],[660,161]],p.glow,3);line([[0,249],[660,249]],p.line,3);
  for(const x of [194,465]){oval(x,127,33,36,shine(x,127,31,'#ffecb270'));curve(x-4,111,8,21,3,p.shade);curve(x-2,113,4,12,2,'#fff0b0');}
 }
}

function paintSpecialShelterOutside(c,look,p,window){
 const {curve,poly,oval,line,fade}=shelterCanvasTools(c);
 if(look.type==='palace'||look.type==='villa'){paintLuxuryShelterOutside(c,look,p,window);return;}
 const gate=(x,y,w,h,metal=false)=>{
  const radius=look.entry==='square'?4:Math.min(18,w*.25);
  curve(x,y,w,h,radius,p.line);
  curve(x+5,y+5,w-10,h-6,radius*.7,fade(p.shade,p.wall,h*2));
  if(metal)for(let k=y+12;k<y+h-2;k+=8)line([[x+7,k],[x+w-7,k]],'#364745aa',2);
  else for(let k=x+14;k<x+w-5;k+=10)line([[k,y+12],[k,y+h-5]],'#5f4e3a72',1.5);
  oval(x+w*(metal?.5:.75),y+h*(metal?.72:.52),3,3,p.glow);
  curve(x-6,y+h-2,w+12,6,2,p.panel);
  if(look.entry==='canopy'){
   poly([[x-12,y+7],[x+w/2,y-9],[x+w+12,y+7],[x+w+7,y+11],[x+w/2,y-2],[x-8,y+11]],p.roof);
   line([[x-7,y+10],[x+w+7,y+10]],p.line,2);
  }
 };
 if(look.type==='castle'){
  const crenels=(x,y,w)=>{curve(x,y,w,14,2,p.line);for(let i=0;i<4;i++)curve(x+i*(w-13)/3,y-10,13,16,2,p.panel);line([[x+2,y+12],[x+w-2,y+12]],p.shade,3);};
  curve(121,87,98,145,3,fade(p.panel,p.shade,220));
  crenels(115,89,110);line([[170,83],[170,52]],p.line,2);
  poly([[172,53],[207,55],[197,62],[207,69],[172,68]],p.roof);
  for(const x of [55,232]){
   curve(x,109,54,123,3,fade(p.panel,p.shade,230));crenels(x-3,108,60);
   line([[x+10,127],[x+10,222]],'#ffefbb65',2);
   curve(x+19,138,15,32,8,p.line);curve(x+23,142,7,23,4,p.glow);
  }
  curve(103,153,132,78,2,fade(p.wall,p.shade,240));crenels(102,154,136);
  for(const [x,w,top] of [[60,44,174],[237,44,174],[106,128,171]]){
   for(let y=top;y<224;y+=11){
    line([[x,y],[x+w,y]],'#514b3d60',1.4);
    for(let i=x+9+(y%3)*3;i<x+w;i+=19)line([[i,y],[i,y+9]],'#514b3d58',1.1);
   }
  }
  gate(130,168,79,63);
 }else if(look.type==='chalet'){
  curve(72,147,198,84,5,fade(p.panel,p.shade,235));
  poly([[60,156],[168,81],[284,156]],p.wall);
  for(let i=0;i<5;i++)line([[121-i*8,115+i*8],[216+i*8,115+i*8]],'#6b594b68',2);
  curve(228,87,24,52,4,p.shade);curve(224,83,32,8,2,p.panel);
  poly([[43,155],[168,66],[298,154],[288,166],[168,87],[54,167]],fade(p.roof,p.line,170));
  line([[54,154],[168,74],[288,153]],'#fbe5b85e',2);
  window(79,170);window(223,170);
  curve(145,111,46,30,4,p.line);curve(150,115,36,22,3,p.glow);
  line([[168,115],[168,136]],p.shade,2);
  line([[104,150],[236,150]],p.line,4);
  for(let x=112;x<234;x+=15)line([[x,138],[x,149]],p.shade,3);
  gate(143,173,54,57);
 }else{
  curve(49,135,237,95,5,fade(p.panel,p.shade,235));
  poly([[41,133],[73,106],[269,106],[299,133],[290,142],[50,142]],fade(p.roof,p.line,155));
  line([[58,132],[284,132]],'#fff2cc77',2);
  for(const x of [69,236]){
   curve(x,157,31,42,3,p.line);curve(x+4,161,23,34,2,p.glow);line([[x+15,162],[x+15,194]],p.shade,2);
   curve(x-3,196,37,4,1,p.shade);
  }
  curve(123,143,93,15,3,p.panel);line([[143,151],[196,151]],p.shade,2);
  gate(121,163,98,67,true);
  curve(62,222,215,8,1,p.shade);line([[108,233],[232,233]],p.line,4);
 }
}
function paintSpecialShelterWall(c,type,p,tools){
 const {curve,poly,oval,line,fade}=tools;
 if(type==='palace'||type==='villa'){paintLuxuryShelterWall(c,type,p,tools);return;}
 if(type==='castle'){
  c.fillStyle=fade(p.panel,p.shade,260);c.fillRect(0,0,660,261);
  for(let y=11;y<258;y+=22){
   line([[0,y],[660,y]],'#544e447d',2);
   for(let x=24+(Math.floor(y/22)%2)*29;x<660;x+=58)line([[x,y],[x,y+21]],'#544e446d',2);
  }
  for(const x of [24,320,616]){curve(x,0,23,259,3,p.shade);line([[x+3,0],[x+3,253]],'#f8e6ae61',3);curve(x-5,245,34,13,3,p.wall);}
  for(const x of [208,389]){poly([[x,32],[x+62,32],[x+62,128],[x+31,148],[x,128]],p.roof);line([[x-3,33],[x+65,33]],p.line,4);oval(x+31,87,9,13,p.glow);}
 }else if(type==='chalet'){
  for(let x=10;x<660;x+=29)line([[x,10],[x,261]],'#72564152',1.6);
  for(const x of [15,319,627]){curve(x,0,19,261,4,p.line);line([[x+4,7],[x+4,250]],p.shade,2);}
  line([[0,25],[660,25]],p.line,9);line([[0,218],[660,218]],p.shade,4);
  for(const x of [197,404]){curve(x,175,59,46,5,p.wall);poly([[x+5,214],[x+23,188],[x+31,201],[x+41,192],[x+53,214]],p.roof);}
 }else{
  c.fillStyle=fade(p.panel,p.shade,261);c.fillRect(0,0,660,261);
  for(let y=14;y<256;y+=18){
   line([[0,y],[660,y]],'#43555355',1.5);
   for(let x=12+(Math.floor(y/18)%2)*28;x<660;x+=57)line([[x,y],[x,y+17]],'#43555349',1.6);
  }
  c.fillStyle=p.roof;c.fillRect(0,155,660,12);
  for(const x of [208,387]){
   curve(x,52,62,69,4,p.shade);curve(x+3,55,56,63,4,p.wall);
   for(let yy=62;yy<115;yy+=9)for(let xx=x+8;xx<x+56;xx+=9)oval(xx,yy,1,1,p.line);
   line([[x+10,78],[x+23,94],[x+30,94]],p.line,3);
   line([[x+33,71],[x+41,95]],p.line,3);oval(x+33,71,5,2,p.glow);
  }
 }
}

function paintShelterOutside(c,look,preview=false){
 const {curve,poly,oval,line,fade,shine}=shelterCanvasTools(c),p=shelterTones[look.palette]||shelterTones.forest;
 c.clearRect(0,0,340,270);
 if(preview){c.fillStyle=fade('#d5e5ce','#f6ecd2',270);c.fillRect(0,0,340,270);oval(166,230,142,30,'#a8bd87bb');}
 oval(170,239,130,15,'#2d473c66');
 const window=(x,y)=>{
  curve(x,y,36,49,6,'#67594b');curve(x+4,y+4,28,40,4,p.glow);
  line([[x+18,y+6],[x+18,y+42]],p.shade,2);line([[x+6,y+24],[x+31,y+24]],p.shade,2);
  curve(x-3,y+42,42,6,2,p.shade);
 };
 if(look.type==='cave'){
  poly([[42,228],[50,176],[72,146],[92,113],[132,102],[153,86],[194,88],[216,103],[249,115],[270,157],[288,171],[297,228]],fade(p.panel,p.shade,240));
  poly([[44,227],[63,179],[88,157],[111,124],[151,111],[158,92],[196,92],[215,104],[189,113],[150,124],[131,148],[106,169],[91,207],[93,231]],'#546e6388');
  poly([[196,102],[234,113],[261,128],[271,168],[289,187],[293,226],[246,229],[247,190],[235,165],[207,150]],'#3a565977');
  curve(104,145,132,88,look.entry==='square'?14:40,'#384a49');
  curve(116,155,108,76,look.entry==='square'?8:36,fade('#3a5a55','#263533',230));
  for(let i=0;i<6;i++)line([[59+i*37,216-i%2*4],[67+i*37,214-i%2*4]],'#d5d6ad66',2);
  oval(167,212,80,29,shine(167,212,76,'#b3e2be33'));
 }else if(look.type==='tent'){
  poly([[53,232],[166,63],[289,232]],fade(p.panel,p.roof,235));
  poly([[168,67],[222,91],[306,227],[289,232]],'#42504488');
  poly([[169,87],[229,229],[107,230]],'#243b39');
  poly([[170,80],[129,199],[111,228],[77,232],[104,178]],p.shade);
  poly([[171,85],[245,230],[226,230],[196,191]],p.panel);
  line([[56,231],[168,69],[288,230]],p.line,3);
  line([[82,194],[37,232]],'#5a6250',2);line([[261,192],[318,232]],'#5a6250',2);
  line([[37,228],[35,237]],p.shade,4);line([[318,229],[320,238]],p.shade,4);
  line([[168,67],[214,70],[195,84],[168,75]],p.glow,4);
  if(look.entry==='square')curve(123,175,94,58,4,'#586650');
  if(look.entry==='canopy')poly([[113,165],[220,162],[240,185],[99,185]],p.glow);
 }else if(['castle','chalet','garage','palace','villa'].includes(look.type)){
  paintSpecialShelterOutside(c,look,p,window);
 }else{
  const cabin=look.type==='cabin';
  const w=cabin?211:202,x=(340-w)/2;
  poly([[61,148],[166,78],[285,148]],fade(p.panel,p.shade,180));
  for(let y=105;y<=135;y+=10){const half=(y-81)*1.48;line([[166-half,y],[166+half,y]],'#69574535',1.2);}
  curve(x,125,w,108,10,fade(p.panel,p.shade,246));
  if(cabin){
   for(let y=136;y<228;y+=12){curve(x-4,y,w+8,9,4,p.wall);line([[x+2,y+7],[x+w-6,y+7]],'#72544071',2);}
   curve(213,82,22,47,5,p.shade);curve(208,79,31,9,5,p.wall);
  }else{
   for(let i=0;i<9;i++)line([[x+15+i*19,150],[x+15+i*19,223]],'#f6e5bf45',1.25);
   curve(207,87,27,42,5,p.shade);curve(203,82,34,10,4,p.wall);
  }
  poly([[44,145],[166,65],[297,145],[279,157],[168,87],[64,158]],fade(p.roof,p.line,177));
  for(let i=0;i<6;i++)line([[166,79+i*3],[74+i*6,151]],'#f7e1ad37',1.2);
  window(79,170);window(222,170);
  curve(142,166,57,67,look.entry==='square'?4:15,p.line);
  curve(148,173,45,59,look.entry==='square'?3:11,p.shade);
  line([[155,183],[155,228]],p.panel,1.4);oval(183,203,3,3,p.glow);
  curve(135,226,76,7,3,p.wall);
 }
 if(look.entry==='canopy'&&look.type!=='tent'){
  poly([[99,155],[239,155],[246,166],[93,166]],p.roof);
  line([[101,165],[100,231]],p.line,3);line([[238,165],[241,230]],p.line,3);
 }
 const lantern=(x,y,lit)=>{
  if(lit)oval(x,y,37,35,shine(x,y,36,'#ffe58fbd'));
  curve(x-5,y-7,10,14,2,'#674d3b');curve(x-3,y-5,6,8,2,lit?'#fff1a7':p.glow);
  line([[x-4,y-8],[x+4,y-8]],'#665542',1.6);
 };
 const crystal=(x,y,h)=>{
  poly([[x-8,y],[x-8,y-h*.65],[x+2,y-h],[x+8,y-h*.52],[x+9,y]],look.decor==='crystal_entry'?'#9c7bc7':'#6da9a0');
  poly([[x-7,y-h*.62],[x+2,y-h],[x,y-h*.4],[x-3,y-1]],'#e4edcc99');
 };
 if(look.decor==='pots'||look.decor==='fern')for(const [x,y] of [[74,232],[267,232]]){
  curve(x-12,y-11,23,14,4,'#ad7557');for(let i=0;i<5;i++){const dx=(i-2)*5;line([[x,y-9],[x+dx,y-23-Math.abs(dx)/2]],'#3f6950',2);oval(x+dx,y-24-Math.abs(dx)/2,4,look.decor==='fern'?10:6,i%2?'#729b60':'#8db172');}
 }
 if(look.decor==='trail_crystals'||look.decor==='crystal_entry')for(const [x,y,h] of [[71,235,20],[88,235,32],[245,235,28],[266,237,19]])crystal(x,y,h);
 if(look.decor==='golden_lanterns'){lantern(116,176,true);lantern(218,176,true);}
 if(look.decor==='starlight_garland'){
  line([[91,157],[132,170],[170,173],[209,168],[250,151]],'#547756',2);
  for(let i=0;i<9;i++){const x=93+i*19,y=155+17*Math.sin(i*Math.PI/8);oval(x,y,12,12,shine(x,y,12,'#fff09caa'));oval(x,y,3,3,'#fff3b7');}
 }
 if(look.decor==='aurora_lights'){
  for(const [x,y,tint] of [[74,205,'#81f1dc'],[266,205,'#d7a1ff']]){
   oval(x,y+5,37,44,shine(x,y+5,39,tint+'ae'));curve(x-3,208,6,26,2,'#445760');
   poly([[x-12,y],[x,y-13],[x+12,y],[x+7,y+16],[x-7,y+16]],'#364c5c');
   poly([[x-8,y+1],[x,y-8],[x+8,y+1],[x+4,y+11],[x-4,y+11]],tint);
   line([[x,y-8],[x,y+11]],'#fbfffbd9',1.3);
   curve(x-10,230,20,7,3,'#52706c');
  }
  for(const [x,y,w,tint] of [[108,230,27,'#86e4c4'],[157,236,36,'#96ccff'],[223,230,33,'#d7aaff']])oval(x,y,w,7,shine(x,y,w,tint+'99'));
 }
 if(look.decor==='jade_garden'){
  for(const [x,side] of [[58,-1],[282,1]]){
   oval(x,240,26,6,'#465b4d80');curve(x-17,222,34,16,5,'#435f55');
   oval(x,223,14,4,'#87a47a');
   for(let i=0;i<5;i++){
    const dx=(i-2)*5,h=22+(i*11)%25;
    line([[x+dx,224],[x+dx+side*7,224-h]],i%2?'#547859':'#8faf72',2.4);
    for(let n=0;n<3;n++)oval(x+dx+side*(4+n*2),219-h+n*7,6,2.4,n%2?'#649372':'#97b96a');
   }
  }
  oval(170,246,41,9,'#51685c');oval(170,243,37,8,'#a2ad80');oval(170,242,29,5,'#659b91');
  curve(165,229,10,14,3,'#758c78');oval(170,228,15,4,'#abbe9b');
  line([[160,231],[155,235],[155,239]],'#addfd2b2',1.5);line([[179,231],[184,236],[184,239]],'#bfe7d4be',1.5);
 }
 if(look.decor==='vine_pergola'||look.decor==='blossom_porch'){
  const flower=look.decor==='blossom_porch';
  for(const x of [105,230]){curve(x-4,164,9,71,3,'#765440');curve(x-2,168,2,63,1,'#b68b65');}
  line([[104,168],[119,147],[148,135],[171,131],[199,138],[219,150],[232,168]],flower?'#668053':'#81583e',5);
  for(let i=0;i<15;i++){
   const k=i/14,x=104+126*k,y=168-37*Math.sin(k*Math.PI);
   oval(x,y+3,7,5,i%2?'#3e7950':'#71975a');
   if(flower&&i%2===0){for(let j=0;j<5;j++)oval(x+Math.cos(j*1.257)*3,y+Math.sin(j*1.257)*3,2.7,2.7,'#e9a1aa');oval(x,y,1.9,1.9,'#ffe8a6');}
   else if(!flower&&i%3===0){for(let j=0;j<4;j++)oval(x+2*Math.sin(j),y+9+j*2,2.2,2.2,'#9b69a1');}
  }
  for(const x of [89,249]){curve(x-13,221,24,16,4,'#a96b58');for(let i=-1;i<=1;i++){line([[x,225],[x+i*7,211]],'#6c8c59',2);oval(x+i*7,210,4,4,flower?'#efaabd':'#a785bf');}}
 }
 if(look.decor==='stone_fountain'){
  const x=246,y=243;
  oval(x,y+4,30,7,'#5a575581');oval(x,y,29,8,'#76868d');oval(x,y-2,22,5,'#83bfd0');
  curve(x-6,y-22,12,24,3,'#a9b5b4');oval(x,y-21,18,6,'#697c86');oval(x,y-22,14,4,'#a6d8dd');
  line([[x,y-24],[x,y-37],[x+5,y-29]],'#c8f2f1e8',1.8);
  line([[x-12,y-19],[x-17,y-13],[x-15,y-3]],'#a5d9deef',1.5);
  line([[x+13,y-19],[x+17,y-11],[x+15,y-3]],'#a5d9deef',1.5);
 }
 if(look.decor==='bamboo_fence'){
  for(const [a,b] of [[53,110],[230,287]]){
   for(const y of [216,225])line([[a,y],[b,y+3]],'#b69b6b',4);
   for(let x=a;x<=b;x+=9){line([[x,235],[x-2,208+(x%5)]],x%2?'#e1c581':'#c3ab65',3.4);line([[x-2,221],[x+2,223]],'#766449',1.4);}
  }
  for(let i=0;i<6;i++)oval(160+i*3,229+i*5,12+i*.55,3.8,i%2?'#a1a094':'#bdad93');
 }
 if(look.decor==='firefly_garden'){
  for(const x of [76,113,244,275]){
   oval(x,235,13,5,'#4e745c');for(let i=-1;i<=1;i++){line([[x,234],[x+i*7,219]],'#5b8765',2);oval(x+i*7,218,3.7,3.5,i%2?'#d18bca':'#ac93da');}
  }
  for(const [x,y] of [[68,213],[103,200],[115,215],[238,205],[263,213],[279,198]]){
   oval(x,y,10,9,shine(x,y,9,'#e9f692a0'));oval(x,y,1.8,1.8,'#fff8ba');
  }
 }
 if(look.flag==='ES'){
  line([[44,235],[44,136]],'#735d4d',3);
  line([[43,233],[43,138]],'#dfbd83',1);
  oval(44,134,3.8,3.8,'#e3bf72');
  poly([[45,142],[58,139],[69,143],[83,140],[83,166],[69,169],[58,165],[45,168]],'#b62a3b');
  poly([[45,148],[58,145],[69,149],[83,146],[83,160],[69,163],[58,159],[45,162]],'#f6ca52');
  curve(52,151,6,6,1,'#c64548');
  line([[46,144],[58,141],[69,145],[82,142]],'#ffcba542',1);
 }
 const sign=dinoHouseSign(look.sign);
 if(sign){
  const y=look.type==='tent'?106:112;
  line([[134,y+8],[138,y+21]],'#54403a',2);line([[205,y+8],[201,y+21]],'#54403a',2);
  curve(87,y-13,166,30,7,'#49362f');curve(90,y-11,160,25,5,'#a9784e');
  line([[96,y+9],[242,y+9]],'#6b493c',1);
  c.save();c.fillStyle='#fff1cf';c.font='bold 14px system-ui, sans-serif';c.textAlign='center';c.textBaseline='middle';
  c.fillText(sign,170,y+1,145);c.restore();
 }
}
const SHELTER_WINDOW_SKIES={
 day:['#87b8c2','#e1e9be','#98b695','#789d87'],
 dawn:['#87a0b7','#ffd6ab','#a7aa8c','#829685'],
 dusk:['#807fa3','#ffc294','#a29785','#7b8b83'],
 overcast:['#718891','#c1d0ca','#8ba29c','#637d76'],
 night:['#152442','#617796','#475c77','#334760'],
 'night-cloud':['#26344c','#667d8c','#485c69','#384c5e']
};
function shelterWindowSky(light,sample,rain,now){
 const cloudy=rain||Number(sample?.cloud_cover)>=72||[3,45,48,95,96,99].includes(Number(sample?.weather_code));
 if(light?.isDay===false)return cloudy?'night-cloud':'night';
 if(cloudy)return 'overcast';
 const [start,end]=light?.window??[];
 if(light?.isDay===true&&Number.isFinite(now)&&end>start){
  const progress=(now-start)/(end-start);
  if(progress<.10)return 'dawn';
  if(progress>.90)return 'dusk';
 }
 return 'day';
}
function paintShelterWindow(c,x,sky,tools){
 const {curve,poly,oval,line}=tools,[top,low,ridge,trees]=SHELTER_WINDOW_SKIES[sky]??SHELTER_WINDOW_SKIES.day;
 const gradient=c.createLinearGradient(0,58,0,143);
 gradient.addColorStop(0,top);gradient.addColorStop(1,low);
 curve(x,51,116,100,7,'#705a4c');
 c.save();c.beginPath();c.roundRect(x+7,58,102,85,5);c.clip();
 c.fillStyle=gradient;c.fillRect(x+7,58,102,85);
 if(sky==='night'){
  const dots=x<300?[[18,76],[40,69],[62,84],[85,65],[96,91],[30,93]]:[[17,68],[34,83],[46,72],[73,69],[88,86],[98,73]];
  dots.forEach(([u,v],i)=>{const r=i%3===0?1.55:.95;oval(x+u,v,r,r,'#e1edf0d0');});
 }else if(sky==='overcast'||sky==='night-cloud'){
  const tint=sky==='overcast'?'#dce4df70':'#b0c1cf38';
  for(const [u,v,w,h] of [[15,81,28,5],[64,72,37,5],[94,92,28,4]])oval(x+u,v,w,h,tint);
 }
 poly([[x+7,125],[x+36,108],[x+62,118],[x+94,105],[x+109,117],[x+109,143],[x+7,143]],ridge);
 oval(x+57,135,62,18,trees);
 c.restore();
 const bar=sky.startsWith('night')?'#b9ad99':'#ecd1a7';
 line([[x+57,58],[x+57,142]],bar,4);line([[x+8,101],[x+107,101]],bar,4);
}
function paintRoomCurtain(c,x,finish,tools){
 if(finish.curtain==='none')return;
 const [_,light,dark]=ROOM_CURTAINS[finish.curtain],{curve,oval,line,poly}=tools;
 const y=49,end=finish.length==='long'?166:122;
 line([[x-8,43],[x+124,43]],'#665248',4);oval(x-8,43,4,4,'#caab73');oval(x+124,43,4,4,'#caab73');
 for(let i=0;i<2;i++){
  const s=i===0?1:-1,start=i===0?x-4:x+120,width=finish.open?28:62;
  poly([[start,y],[start+width*s,y],[start+(width-(finish.open?11:2))*s,(y+end)*.56],[start+(width+1)*s,end],[start,end]],dark);
  poly([[start+3*s,y],[start+(width-4)*s,y],[start+(width-(finish.open?13:7))*s,(y+end)*.57],[start+(width-3)*s,end-3],[start+3*s,end-3]],light);
  for(let f=7;f<width-5;f+=9)line([[start+f*s,y+3],[start+(f-(finish.open?2:0))*s,end-6]],dark+'55',2);
  if(finish.open)curve(Math.min(start,start+21*s),Math.floor((y+end)/2)+5,22,6,3,'#e4be83');
 }
}

function paintShelterInside(c,look,sky='day',finish=readRoomFinish()){
 const p=shelterTones[look.palette]||shelterTones.forest,tools=shelterCanvasTools(c),{poly,oval,line,fade,shine}=tools;
 c.clearRect(0,0,660,310);
 c.fillStyle=fade(p.panel,p.shade,310);c.fillRect(0,0,660,310);
 if(look.type==='cave'){
  c.fillStyle=fade(look.palette==='moon'?'#657586':'#63796c','#455553',280);c.fillRect(0,0,660,280);
  for(let i=0;i<8;i++){const x=8+i*92,y=109+(i%3)*26;line([[x,y],[x+38,y-17],[x+72,y+4]],'#b8c5a145',3);}
  poly([[0,52],[54,69],[99,39],[141,67],[224,54],[259,28],[339,48],[391,65],[478,31],[538,53],[610,27],[660,46],[660,0],[0,0]],'#435352');
  for(const [x,y,h] of [[60,242,42],[91,243,29],[532,243,33],[592,243,46]]){
   oval(x,y-17,52,29,shine(x,y-17,42,'#abf1da60'));poly([[x-12,y],[x-8,y-h*.5],[x+3,y-h],[x+12,y]],'#86c2bf');
  }
 }else if(look.type==='tent'){
  for(const x of [70,200,330,460,590])line([[x,0],[x+8,261]],'#7d6a5a55',3);
  oval(317,96,238,156,shine(317,96,250,'#fff7c77d'));
 }else{
  const special=['castle','chalet','garage','palace','villa'].includes(look.type);
  if(special)paintSpecialShelterWall(c,look.type,p,tools);
  else for(let i=0;i<20;i++){const k=i*34;if(look.type==='cabin'){if(i<14)line([[0,12+i*18],[660,12+i*18]],'#81635464',2);}else line([[k,4],[k,268]],'#a5815866',1);}
  for(const x of [70,474]){
   paintShelterWindow(c,x,sky,tools);
   if(look.type==='castle')line([[x-4,145],[x-4,57],[x+10,41],[x+58,30],[x+105,41],[x+120,57],[x+120,145]],'#5a5550',5);
   if(look.type==='palace')line([[x-4,145],[x-4,58],[x+10,45],[x+58,30],[x+105,45],[x+120,58],[x+120,145]],'#acd5cc',3);
   if(look.type==='villa')line([[x-4,151],[x+120,151]],'#f3d9a8',5);
   if(look.type==='garage')for(const [dx,y] of [[4,55],[111,55],[4,146],[111,146]]){oval(x+dx,y,2,2,'#dde3dd');}
  }
 }
 const paint=ROOM_PAINT[finish.wall];
 if(paint?.[1]){
  c.save();
  if(rainHasWindow(look.type)){
   c.beginPath();c.rect(0,0,660,261);
   for(const x of [70,474])c.rect(x,51,116,100);
   c.clip('evenodd');
  }
  c.globalAlpha=['cave','castle','chalet','garage','palace','villa'].includes(look.type)?.50:.83;c.fillStyle=fade(paint[1],paint[2],261);c.fillRect(0,0,660,261);c.restore();
 }
 if(rainHasWindow(look.type))for(const x of [70,474])paintRoomCurtain(c,x,finish,tools);
 const [_,light,dark]=ROOM_FLOORS[finish.floor];
 c.save();c.beginPath();c.rect(0,261,660,49);c.clip();c.fillStyle=fade(light,dark,310);c.fillRect(0,261,660,49);
 for(let y=273;y<309;y+=10)line([[0,y],[660,y]],dark+'aa',1.5);
 if(finish.floor==='tile'||finish.floor==='stone'){
  for(let row=0;row<5;row++)for(let x=-44+(row%2)*35;x<660;x+=70){
   const yy=263+row*10;line([[x,yy],[x+6,yy+10]],dark+'d0',1.5);
   if((row+Math.round(x/70))%3===0)oval(x+32,yy+4,23,2,light+'54');
  }
 }else for(let i=0;i<28;i++){const x=i*27%660,y=269+(i*17)%37;line([[x,y],[x+34+(i%3)*15,y-1]],light+'77',1);}
 c.restore();
}
function refreshSceneShelter(scene=sceneRef){
 updateShelterButton();
 if(!scene?.textures)return;
 const ownLook=effectiveShelter(),land=activeConnectedLand()??scene.parcelView?.land,visibleLook=land?(land.look??connectedLandLook({...land,color:land.palette})??readShelter(null).appearance):ownLook,look=guestShelter?readShelter(guestShelter.look).appearance:ownLook,finish=activeRoomFinish(),fingerprint=JSON.stringify([look,visibleLook,finish]);
 if(scene.shelterLook===fingerprint)return;
 const render=(key,w,h,paint)=>{
  const t=scene.textures.exists(key)?scene.textures.get(key):scene.textures.createCanvas(key,w,h);
  const c=t.getContext();paint(c,look);t.refresh();
 };
 render('dm-active-shelter',340,270,c=>paintShelterOutside(c,visibleLook));
 const sky=rainHasWindow(look.type)?shelterWindowSky(worldSceneLight,localWeather,dinoRainNow(localWeather),worldWeatherClock()):null;
 render('dm-active-wall',660,261,(c,look)=>paintShelterInside(c,look,sky??'day',finish));
 scene.shelterWindowMode=sky;
 render('dm-active-floor',660,49,(c,look)=>{c.save();c.translate(0,-261);paintShelterInside(c,look,'day',finish);c.restore();});
 scene.shelterLook=fingerprint;
}
function syncShelterWindow(scene,time){
 const look=guestShelter?readShelter(guestShelter.look).appearance:effectiveShelter();
 if(!homeInside||!rainHasWindow(look.type)||time<(scene.shelterWindowCheck??0))return;
 scene.shelterWindowCheck=time+400;
 const mode=shelterWindowSky(worldSceneLight,localWeather,dinoRainNow(localWeather),worldWeatherClock());
 if(mode===scene.shelterWindowMode)return;
 const t=scene.textures.get('dm-active-wall');if(!t?.getContext)return;
 scene.shelterWindowMode=mode;paintShelterInside(t.getContext(),look,mode,activeRoomFinish());t.refresh();
}
function paintRoomFurniture(scene,group,key){
 const g=scene.add.graphics();group.add(g);
 const color=roomItemColor(key),ct=(fallback,shade=0)=>roomColorTone(color,fallback,shade);
 const box=(x,y,w,h,r,c,a=1)=>{g.fillStyle(c,a);g.fillRoundedRect(x,y,w,h,r);};
 const oval=(x,y,w,h,c,a=1)=>{g.fillStyle(c,a);g.fillEllipse(x,y,w,h);};
 const line=(x,y,x2,y2,c,w=2)=>{g.lineStyle(w,c);g.lineBetween(x,y,x2,y2);};
 const wooden=(x,y,w,h)=>{box(x,y,w,h,4,0x684a39);box(x+2,y,w-4,h-4,4,0xa67b53);line(x+6,y+5,x+w-5,y+5,0xd5ab76);};
 const foot=(x,y)=>box(x,y,7,18,2,0x604635);
 switch(key){
  case 'sofa':
   oval(0,29,148,15,0x2d3e2e,.22);foot(-59,16);foot(52,16);
   box(-70,-32,140,53,15,ct(0x38594b,-0.31));box(-68,-34,136,47,14,ct(0x6a9372,0));box(-47,-27,46,29,9,ct(0x87a985,0.25));box(2,-27,46,29,9,ct(0x87a985,0.25));
   box(-65,0,130,19,9,ct(0x577d61,-0.18));box(-73,-9,21,30,8,ct(0x6d9476,0.12));box(52,-9,21,30,8,ct(0x6d9476,0.12));
   box(-43,-20,26,23,6,0xe6bf81);box(18,-23,27,25,7,0xb36f62);line(-38,-5,-22,-5,0xf5dfaa);
   break;
  case 'table':
   oval(0,28,92,13,0x372b24,.23);foot(-34,9);foot(27,9);foot(-28,15);foot(19,15);
   wooden(-45,-8,90,20);oval(0,-8,93,21,ct(0xc79462,0));oval(0,-11,75,12,ct(0xd7ac7a,0.26));
   oval(14,-17,27,10,0x326879);oval(14,-21,23,8,0x77b9c9);
   break;
  case 'chair':
   oval(0,28,58,11,0x342b23,.20);wooden(-24,-34,48,38);box(-18,-28,36,23,4,ct(0xc89764,0.23));foot(-20,13);foot(16,13);
   wooden(-27,-2,54,22);box(-22,-7,44,16,6,ct(0xc6866a,0));break;
  case 'dresser':
   oval(0,32,94,12,0x342b23,.23);foot(-39,20);foot(31,20);wooden(-44,-34,88,68);
   for(let i=0;i<3;i++){box(-37,-28+18*i,74,15,3,i%2?ct(0xbb9268,-0.05):ct(0xc69b70,0.19));box(-7,-23+18*i,14,4,2,0x635247);oval(-6,-22+18*i,3,3,0xe3c68a);}
   break;
  case 'basket':
   oval(0,21,70,12,0x282f26,.25);box(-33,-17,66,34,11,ct(0x93643c,-0.25));oval(0,-17,65,21,ct(0xd9ae6e,0.23));oval(0,-17,53,13,0x714f38);
   box(-19,-24,24,12,5,0xce7e69);box(2,-22,16,14,5,0x86aa91);
   for(let i=-25;i<=26;i+=8){line(i,-7,i+3,14,ct(0xc09256,0));}
   line(-28,5,28,5,ct(0xdfb676,0.36),3);break;
  case 'picture':
   wooden(-37,-28,74,58);box(-30,-22,60,44,3,ct(0xf3ddad,0.35));box(-24,-16,48,32,2,ct(0x97beb1,0.14));oval(8,-7,12,12,0xffd98b);
   g.fillStyle(0x608669);g.fillTriangle(-23,15,-9,-3,6,15);g.fillStyle(0x4b6a58);g.fillTriangle(-3,15,11,-1,23,15);break;
  case 'clock':
   oval(1,2,46,46,ct(0x5e4435,-0.35));oval(0,0,39,39,ct(0xd7b37f,0));oval(0,0,32,32,0xfbebca);
   for(let i=0;i<12;i++){const a=i*Math.PI/6;oval(Math.cos(a)*12,Math.sin(a)*12,2,2,0x765741);}
   line(0,0,-6,5,0x51453e,2);line(0,0,2,-10,0x51453e,2);oval(0,0,4,4,0x674b3a);break;
  case 'rug':
   oval(0,3,262,35,0x513f36,.28);oval(0,0,260,32,ct(0xa75951,-0.24));oval(0,0,231,23,ct(0xe2a878,0.3));oval(0,0,186,15,ct(0xb97261,0));
   for(let i=-91;i<=92;i+=23)oval(i,0,9,4,0xf4d09a);break;
  case 'plant':
   oval(0,49,61,12,0x2d3a29,.23);box(-21,12,42,37,8,ct(0xab6443,-0.1));box(-26,12,52,10,5,ct(0xcf8660,0.22));
   line(0,17,-2,-44,0x416643,6);
   oval(-17,-18,35,23,0x46875b);oval(19,-23,40,25,0x559b63);oval(-6,-42,27,28,0x6da768);
   oval(-19,-37,21,13,0x548952);oval(13,-6,27,12,0x7db777);break;
  case 'lamp':
   box(-4,-21,8,77,2,0x715741);oval(0,56,48,13,0x665342);
   if(roomLampOn())oval(0,-24,75,71,0xffe6a3,.17);g.fillStyle(ct(0xd3a571,0));g.fillTriangle(-30,-13,-13,-58,30,-13);box(-16,-59,32,11,5,ct(0xe8c98d,0.22));
   oval(0,-12,59,12,roomLampOn()?0xffd87d:ct(0x986c49,-.15));break;
  case 'toy':
   oval(0,14,38,10,0x442f2d,.24);oval(0,0,30,30,ct(0x9d4544,-0.34));oval(-1,-2,28,27,ct(0xe96c65,0));oval(-7,-7,8,8,0xffe6a3);break;
  case 'shelf':
   wooden(-53,7,106,13);box(-46,17,7,13,2,0x795b43);box(37,17,7,13,2,0x795b43);
   box(-42,-23,17,30,4,ct(0x769c76,0.28));box(-22,-18,15,25,3,ct(0xbf8659,-0.19));box(-5,-28,16,35,4,ct(0x71939e,0));
   box(21,-13,20,20,7,0xc58b67);oval(31,-13,20,6,0xe3ae87);break;
 }
}

function paintDinoWorld(scene){
 const R=seed=>()=>{seed=(Math.imul(seed,1664525)+1013904223)|0;return (seed>>>0)/4294967296;};
 const paint=(key,w,h,draw)=>{const t=scene.textures.createCanvas(key,w,h),c=t.getContext();draw(c);t.refresh();};
 const grad=(c,x,y,w,h,stops)=>{const g=c.createLinearGradient(x,y,w,h);for(const [p,col] of stops)g.addColorStop(p,col);return g;};
 const ellipse=(c,x,y,a,b,f)=>{c.fillStyle=f;c.beginPath();c.ellipse(x,y,a,b,0,0,Math.PI*2);c.fill();};
 const path=(c,p,f)=>{c.fillStyle=f;c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.fill();};
 const rounded=(c,x,y,w,h,r,f)=>{c.fillStyle=f;c.beginPath();c.roundRect(x,y,w,h,r);c.fill();};
 const stroke=(c,p,f,w)=>{c.strokeStyle=f;c.lineWidth=w;c.lineCap='round';c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.stroke();};
 // Baked gradients also render on phones using Canvas fallback.
 paint('dm-sky',256,360,c=>{c.fillStyle=grad(c,0,0,0,360,[[0,'#699aa5'],[.47,'#9cc1b4'],[1,'#eae2b6']]);c.fillRect(0,0,256,360);});
 const palettes=[['#b9d087','#4a7350','#8c7557','#3a3238'],['#b9c877','#667351','#947354','#41353f'],['#9aba82','#376b5a','#626859','#293943'],['#c4ab80','#8a7355','#a16e51','#463744'],['#96b9a2','#557b75','#67777c','#323749']];
 const ridge=(c,w,h,y,amp,col,r)=>{c.fillStyle=col;c.beginPath();c.moveTo(0,h);c.lineTo(0,y);for(let x=0;x<w;x+=32){const yy=y+Math.sin(x/w*Math.PI*4)*amp*.38+(r()-.5)*amp*.62;c.quadraticCurveTo(x,y+amp*.19,x+32,yy);}c.lineTo(w,h);c.closePath();c.fill();};
 for(let i=0;i<5;i++){
  const [light,green,loam,dark]=palettes[i];
  paint('dm-ground-'+i,512,228,c=>{const rng=R(914+i*89);c.fillStyle=grad(c,0,0,0,228,[[0,light],[.029,green],[.083,loam],[.64,dark],[1,'#29343b']]);c.fillRect(0,0,512,228);for(let q=0;q<230;q++){const x=rng()*512,y=11+rng()*196,w=2+rng()*13;ellipse(c,x,y,w,.35+rng()*2,rng()<.45?'#e6bb8933':'#172a3433');}for(let q=0;q<82;q++){const x=q*6.3,y=4+rng()*5;stroke(c,[[x,y],[x+(rng()-.5)*7,y-2-rng()*6]],rng()<.4?light:green,1+rng());}const oc=grad(c,0,64,0,228,[[0,'#1a263700'],[1,'#1b243351']]);c.fillStyle=oc;c.fillRect(0,64,512,164);});
  paint('dm-trail-'+i,512,76,c=>{
   const rng=R(7500+i*311);
   c.fillStyle=grad(c,0,0,0,76,[[0,'#51794c00'],[.16,green],[.25,light],[.34,loam],[.53,loam],[.68,'#b49a72'],[.76,green],[.83,loam+'b0'],[1,loam+'00']]);
   c.beginPath();c.moveTo(0,7);for(let x=0;x<=512;x+=8)c.lineTo(x,7+Math.sin(x/512*Math.PI*4)*2+Math.sin(x/512*Math.PI*10)*1.25);c.lineTo(512,76);c.lineTo(0,76);c.closePath();c.fill();
   for(let j=0;j<154;j++){const x=rng()*512,y=13+rng()*54,a=1+rng()*3.8;ellipse(c,x,y,a,.3+rng()*.95,j%3===0?'#ead9a64b':'#443e3738');}
   for(let j=0;j<44;j++){const x=rng()*512,y=j%2?18+rng()*5:58+rng()*4;stroke(c,[[x,y],[x+(rng()-.5)*8,y-2-rng()*5]],j%3===0?light:green,1+rng()*.65);}
  });
  for(let layer=0;layer<3;layer++)paint('dm-ridge-'+i+'-'+layer,768,400,c=>{
   const rng=R(13913+i*619+layer*339),tones=[['#5d8a8a','#c8d7aa'],['#4a756b','#a1b58b'],['#274f50','#79966e']][layer];
   const biomeHue=[tones[0],tones[0],layer===0?'#58877d':'#315f60',layer===0?'#ad8f86':'#786d63',layer===0?'#7b8fa2':'#4d677b'][i];
   const ground=[192,238,285][layer];
   ridge(c,768,400,ground,[94,104,75][layer],grad(c,0,ground-110,0,400,[[0,biomeHue],[1,tones[1]]]),rng);
   if(layer!==0){for(let n=0;n<65;n++){const x=n*12+rng()*9,y=ground+(Math.sin(x/768*12.566)*17)+(rng()-.70)*29,size=(6+rng()*20)*(layer===1?.7:1.15);const foliage=i===3?'#8f817575':i===4?'#46637566':layer===1?'#426e6066':'#2e5b55a5';if(i===2||i===4)path(c,[[x-size*.3,y],[x+size*.1,y-size],[x+size*.49,y],[x,y+size*.15]],foliage);else ellipse(c,x,y,size*.46,size*.56,foliage);}}
   for(let n=0;n<105;n++){const x=rng()*768,y=ground+18+rng()*(380-ground);stroke(c,[[x,y],[x+rng()*13,y+rng()*2]],n%3?'#e1e9b322':'#223f4c20',1+rng()*1.5);}
   c.fillStyle=grad(c,0,320,0,400,[[0,'#d7e4c000'],[1,'#d7e4c077']]);c.fillRect(0,320,768,80);
   c.save();c.globalCompositeOperation='destination-in';c.fillStyle=grad(c,0,0,68,0,[[0,'#0000'],[1,'#000']]);c.fillRect(0,0,768,400);c.restore();
  });
 }
 const paintTreePart=(c,i,part)=>{
  const rng=R(1620+i*129),ink=['#27524e','#39594c','#21494d'][i],green=['#5f925f','#779957','#4e8265'][i],light=['#bad18b','#c4d488','#9cc689'][i];
  const bark=part!=='crown'?grad(c,55,0,128,0,[[0,'#503e38'],[.47,'#9b7952'],[.70,'#725442'],[1,'#3e3b39']]):null;if(bark)path(c,[[61,238],[76,216],[80,164],[53,128],[52,114],[85,146],[96,74],[108,84],[107,149],[138,119],[143,130],[111,166],[117,218],[137,238],[107,232],[87,236]],bark);
  for(let n=0;n<11;n++){const x=77+rng()*41,y=155+rng()*74,dx=(rng()-.5)*5,dy=5+rng()*15,w=1+rng();if(bark)stroke(c,[[x,y],[x+dx,y+dy]],n%2?'#e2af6638':'#43383444',w);}
  if(part==='trunk')return;
  const clusters=i===1?[[47,116,38,34],[140,113,38,37],[96,112,62,47],[91,63,53,43],[127,67,35,34],[57,66,34,32],[94,42,37,33]]:[[56,115,41,38],[139,111,42,39],[94,98,63,56],[66,67,41,39],[121,61,44,40],[91,38,41,29]];
  for(const [x,y,w,h] of clusters){const g=c.createRadialGradient(x-w*.29,y-h*.47,1,x,y,w);g.addColorStop(0,light);g.addColorStop(.52,green);g.addColorStop(1,ink);ellipse(c,x,y,w,h,g);for(let k=0;k<19;k++){const a=rng()*Math.PI*2,f=Math.sqrt(rng())*.84;ellipse(c,x+Math.cos(a)*w*f,y+Math.sin(a)*h*f,1.3+rng()*3.8,.7+rng()*2.2,k%3?'#dce4a635':'#274c4a43');}}
 };
 for(let i=0;i<3;i++)for(const [suffix,part] of [['','both'],['-trunk','trunk'],['-crown','crown']]){
  paint('dm-tree-'+i+suffix,192,244,c=>paintTreePart(c,i,part));
 }
 paint('dm-bush',134,80,c=>{const rng=R(4761);for(const [x,y,w,h] of [[35,48,31,24],[80,42,40,31],[100,51,29,25],[63,56,41,20]]){const g=c.createRadialGradient(x-9,y-9,1,x,y,w);g.addColorStop(0,'#b4c985');g.addColorStop(.54,'#679268');g.addColorStop(1,'#345e53');ellipse(c,x,y,w,h,g);}for(let n=0;n<35;n++)ellipse(c,18+rng()*100,32+rng()*33,1+rng()*2,1+rng()*1.9,n%4?'#d9e7a446':'#f1cb9f88');});
 paint('dm-lake',702,176,c=>{
  ellipse(c,351,92,342,80,grad(c,0,12,0,177,[[0,'#68865f'],[.42,'#9c9566'],[1,'#514c49']]));
  ellipse(c,351,88,324,71,grad(c,0,14,0,160,[[0,'#91bda4'],[.24,'#519d99'],[.74,'#317483'],[1,'#234e66']]));
  // The ford is a shallow strip under the water, centered on the same footing
  // as the land trail. Its submerged pebbles and light gradient read as water.
  c.save();c.beginPath();c.ellipse(351,88,323,70,0,0,Math.PI*2);c.clip();
  c.fillStyle=grad(c,0,64,0,116,[[0,'#a8c9a000'],[.26,'#a7c59734'],[.51,'#acd5a95b'],[.67,'#8bd3c241'],[1,'#71ad9e00']]);
  c.fillRect(22,64,658,52);
  const rng=R(4963);
  for(let i=0;i<78;i++){const x=28+rng()*646,y=74+rng()*28,w=1.5+rng()*4;ellipse(c,x,y,w,.7+rng()*1.28,i%4?'#507e766d':'#d6e0b09a');}
  c.restore();
  const waves=R(4065);
  for(let i=0;i<97;i++){const a=waves()*Math.PI*2,q=Math.sqrt(waves())*.92,x=351+Math.cos(a)*306*q,y=90+Math.sin(a)*57*q;stroke(c,[[x,y],[x+5+waves()*22,y+(waves()-.5)*1.6]],i%4?'#b9dacf47':'#ece9ba74',.5+waves()*1.1);}
  for(let i=0;i<13;i++){const x=81+i*42,y=74+(i%3)*20;ellipse(c,x,y,5+rng()*5,2,'#8fae756e');}
 });
 // Reuse a short strip of the same pixels in front of Dino's toes. This keeps
 // the feet under the surface without changing the walking or scooter physics.
 paint('dm-lake-wade',702,25,c=>{
  const base=scene.textures.get('dm-lake').getSourceImage();
  c.drawImage(base,0,83,702,25,0,0,702,25);
  c.globalCompositeOperation='destination-in';
  const mask=grad(c,0,0,0,25,[[0,'#0000'],[.16,'#0008'],[.36,'#000b'],[1,'#0000']]);
  c.fillStyle=mask;c.fillRect(0,0,702,25);c.globalCompositeOperation='source-over';
 });
 paint('dm-canyon',780,322,c=>{
  const rng=R(26228),face=[[3,279],[117,141],[157,137],[195,160],[231,159],[304,69],[340,62],[390,106],[450,178],[494,149],[565,117],[595,127],[634,161],[680,196],[780,292],[779,322],[1,322]];
  c.save();c.beginPath();face.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.clip();
  c.fillStyle=grad(c,0,62,0,320,[[0,'#e1bd87'],[.35,'#c58863'],[.75,'#966455'],[1,'#543f4b']]);c.fillRect(0,0,780,322);
  for(let i=0;i<50;i++){const y=65+i*5+5*rng(),x=rng()*500-30;stroke(c,[[x,y],[x+69,y+6],[x+160,y-1],[x+276,y+8]],i%4?'#6c4a4b60':'#f2c99e82',.7+rng()*2.9);}
  for(const [x,y,w] of [[115,141,100],[304,66,103],[565,114,80],[672,185,69]]){path(c,[[x,y],[x+w*.64,y+w*.16],[x+w*.91,y+w*.89],[x+w*.52,y+w*1.52],[x-w*.1,y+w*2.35],[x+w*.14,y+w*.7]],'#704b5053');stroke(c,[[x-5,y+5],[x-21,y+35],[x-35,y+83]],'#f7cb9e65',2.4);}
  c.restore(); for(let i=0;i<43;i++){const x=9+rng()*759,y=281+rng()*27;ellipse(c,x,y,1+rng()*8,1+rng()*4,i%3?'#947565bb':'#624958bb');}
 });
 paint('dm-cave',420,260,c=>{
  const rng=R(21211);const outer=[[6,213],[37,163],[62,123],[78,88],[101,73],[146,62],[169,42],[242,34],[269,49],[293,61],[317,73],[368,150],[408,212],[420,249],[0,249]];
  path(c,outer,grad(c,32,28,338,256,[[0,'#a4a8aa'],[.48,'#65798a'],[1,'#37354f']]));
  path(c,[[27,206],[77,151],[112,96],[156,68],[209,60],[239,44],[268,59],[319,87],[347,141],[390,224],[318,201],[286,135],[251,91],[206,75],[148,105],[109,162],[67,220]],'#c5bac755');
  const g=c.createRadialGradient(214,157,12,214,172,140);g.addColorStop(0,'#325965');g.addColorStop(.58,'#273b50');g.addColorStop(1,'#1b243a');
  path(c,[[65,223],[91,179],[111,127],[146,111],[171,88],[223,77],[257,92],[281,115],[297,154],[344,224]],g);
  for(let i=0;i<58;i++){const x=26+rng()*371,y=178+rng()*56;stroke(c,[[x,y],[x+2+rng()*9,y-.8]],i%3?'#92b9bc42':'#34465b49',.7+rng()*1.7);}
  for(const [x,y,w,h,body,glint] of [[104,224,16,45,'#76beb4','#d7ecbf'],[123,221,13,35,'#8790bd','#d3c7f7'],[145,232,26,52,'#67acb1','#c4f2dc'],[280,225,19,44,'#917db0','#d3b9eb'],[305,227,22,57,'#72b7ae','#d0f0d7'],[325,231,12,35,'#8799bb','#bfe0e8']]){
   const glow=c.createRadialGradient(x,y-h*.46,1,x,y-h*.46,h*.76);glow.addColorStop(0,'#7abcd77d');glow.addColorStop(1,'#7abcd700');ellipse(c,x,y-h*.46,w*2.3,h*.82,glow);
   path(c,[[x-w,y],[x-w*.58,y-h*.62],[x+w*.21,y-h],[x+w*.8,y-h*.52],[x+w,y]],body);
   path(c,[[x-w*.58,y-h*.62],[x+w*.21,y-h],[x+w*.05,y-h*.37],[x-w*.41,y]],glint);
  }
 });

 paint('dm-overlook',680,300,c=>{
  const rng=R(7115);
  path(c,[[0,274],[80,210],[142,193],[219,121],[299,82],[341,99],[405,151],[459,138],[529,197],[618,214],[680,264],[680,300],[0,300]],grad(c,0,55,0,300,[[0,'#a5ada4'],[.55,'#7b8e86'],[1,'#4b6964']]));
  path(c,[[0,292],[97,268],[177,248],[276,226],[329,233],[394,219],[490,251],[547,263],[680,282],[680,300],[0,300]],'#4e6d65');
  path(c,[[236,113],[298,82],[346,104],[375,131],[333,112],[306,128],[277,107]],'#bdc4ad');
  for(let i=0;i<58;i++){const x=rng()*680,y=259+rng()*38;stroke(c,[[x,y],[x+5+rng()*11,y-1]],i%4?'#b0c1a356':'#314c4e67',.7+rng()*1.1);}
  for(const [x,y,w,h] of [[489,278,10,26],[510,281,6,17],[541,288,8,21]]){
   path(c,[[x-w,y],[x-w*.5,y-h*.72],[x+w*.2,y-h],[x+w,y]],'#86c2bf');stroke(c,[[x-w*.4,y-h*.6],[x+w*.15,y-h*.85]],'#dbf2d5',1.25);
  }
 });
 paint('dm-room',660,310,c=>{const rng=R(8069);c.fillStyle=grad(c,0,0,480,250,[[0,'#e6cf9e'],[.48,'#d9bf96'],[1,'#a98069']]);c.fillRect(0,0,660,310);for(let x=7;x<660;x+=23){stroke(c,[[x,9],[x-3,267]],'#80584438',1);stroke(c,[[x+2,12],[x,257]],'#f7e0b845',1);}const glow=c.createRadialGradient(326,82,20,326,118,365);glow.addColorStop(0,'#fff5ce76');glow.addColorStop(1,'#fff5ce00');c.fillStyle=glow;c.fillRect(0,0,660,270);c.fillStyle=grad(c,0,256,0,309,[[0,'#734d3d'],[.22,'#ac815c'],[1,'#714d40']]);c.fillRect(0,255,660,55);for(let y=269;y<310;y+=12)stroke(c,[[0,y],[660,y]],'#52394175',1.5);for(let k=0;k<66;k++){const x=rng()*660,y=263+rng()*47;stroke(c,[[x,y],[x+6+rng()*28,y+.5]],k%3?'#e6b07f35':'#4d333363',1);}for(const x of [68,477]){rounded(c,x,53,115,103,7,'#705147');rounded(c,x+6,58,103,91,5,grad(c,x,58,x,153,[[0,'#94bfba'],[1,'#dbe7b4']]));for(let i=0;i<3;i++)ellipse(c,x+28+i*25,130+(i%2)*7,24,16,'#7faaa0');stroke(c,[[x+58,59],[x+58,148]],'#e5d0a8',4);stroke(c,[[x+8,104],[x+106,104]],'#e5d0a8',4);rounded(c,x-4,151,123,7,3,'#9a6f53');}for(const x of [4,656])stroke(c,[[x,2],[x,302]],'#745346',9);stroke(c,[[1,4],[660,4]],'#745346',9);});
 paint('dm-cottage',290,290,c=>{const rng=R(4182);rounded(c,37,112,217,163,10,grad(c,48,142,235,255,[[0,'#dbc195'],[1,'#a27558']]));for(let x=42;x<252;x+=20)stroke(c,[[x,138],[x+1,269]],'#6f59494d',2);path(c,[[5,152],[142,27],[285,150],[266,171],[140,78],[27,173]],grad(c,0,30,0,177,[[0,'#bf875e'],[.45,'#a46652'],[1,'#5d454a']]));for(let i=0;i<40;i++){const y=55+rng()*100,x=144+(rng()-.5)*Math.max(3,(y-56)*2.1);stroke(c,[[x,y],[x+4+rng()*12,y+1]],i%3?'#b97d6a75':'#573e4952',1.6);}rounded(c,112,173,68,103,14,grad(c,114,180,180,260,[[0,'#82604b'],[1,'#453a42']]));for(const x of [61,194]){rounded(c,x,169,37,45,6,'#765549');rounded(c,x+4,173,29,36,3,'#b5cec2');stroke(c,[[x+18,174],[x+18,208]],'#eac99b',2.4);stroke(c,[[x+5,189],[x+33,189]],'#eac99b',2.4);}ellipse(c,165,227,4,4,'#e8c68a');stroke(c,[[112,275],[180,275]],'#513d3e',4);});
 paint('dm-litter',106,55,c=>{
  ellipse(c,53,45,49,7,'#322b304e');rounded(c,2,9,102,36,13,'#244745');
  rounded(c,3,6,100,33,12,grad(c,3,7,90,42,[[0,'#83b5a2'],[.46,'#598876'],[1,'#365850']]));
  rounded(c,9,12,88,23,10,grad(c,0,12,0,35,[[0,'#e0c394'],[1,'#fff0c8']]));
  const rng=R(29351);for(let i=0;i<30;i++)ellipse(c,14+rng()*78,16+rng()*15,.65+rng()*1.25,.7,i%3?'#ae885c55':'#fff9dd');
  stroke(c,[[13,38],[31,41],[75,41],[94,38]],'#acdccaad',1.8);
 });
 paint('dm-litter-poop',32,32,c=>{
  ellipse(c,16,27,13.4,3.8,'#3923236f');
  c.beginPath();c.moveTo(5,27);c.bezierCurveTo(0,23,4,18,9,17);c.bezierCurveTo(7,14,9,11,13,9);
  c.bezierCurveTo(16,7,16,5,15,2);c.bezierCurveTo(22,4,23,7,21,11);
  c.bezierCurveTo(26,12,26,16,24,17);c.bezierCurveTo(31,19,32,25,26,27);
  c.bezierCurveTo(21,30,10,30,5,27);c.closePath();
  c.fillStyle=grad(c,8,7,24,28,[[0,'#bd794f'],[.52,'#965033'],[1,'#542c25']]);c.fill();
  c.lineWidth=1.8;c.strokeStyle='#4b2b26';c.stroke();c.lineCap='round';
  c.beginPath();c.moveTo(10,16);c.quadraticCurveTo(15,19,23,17);c.moveTo(6,23);c.quadraticCurveTo(11,26,20,24);c.strokeStyle='#dca275a0';c.stroke();
 });
 paint('dm-bed',166,63,c=>{rounded(c,8,27,151,30,7,grad(c,8,31,157,48,[[0,'#a77553'],[1,'#64473f']]));rounded(c,7,16,152,20,8,'#e6c6a3');rounded(c,9,13,148,19,8,'#f3d9b4');rounded(c,17,11,45,15,7,'#fff0ce');rounded(c,62,18,93,15,5,grad(c,62,17,152,38,[[0,'#88a99a'],[1,'#5f867e']]));stroke(c,[[66,28],[150,28]],'#def1cb94',1.4);stroke(c,[[13,49],[153,49]],'#d79a6388',1.2);});
}
function addScenery(scene,obj,radius){
 (scene.scenery??=[]).push({obj,radius});
 return obj;
}
const DINO_FESTIVE_PALETTES={
 christmas:['#28534b','#4f8469','#f4bd6d','#ba5362','#fff4cf'],halloween:['#39354f','#71608f','#f6ad56','#bd6337','#fff2c7'],
 newyear:['#273852','#6179ac','#fdd47b','#aa709a','#fff2cf'],lunar:['#592f48','#a34459','#ffd474','#d45655','#fff0bd'],
 spring:['#3b5f60','#91b899','#f5d774','#d18faa','#fff4dd'],carnival:['#38556b','#478b91','#f4c368','#ba62a3','#fff2cf'],
 love:['#6d415b','#a75f80','#f6bc89','#d75c83','#ffe7e7'],memorial:['#423b5d','#765987','#ffbd55','#d8844d','#fff3c9'],
 summer:['#365b6b','#55a09a','#ffca66','#d9796d','#fff4c4'],festive:['#254c5c','#467b89','#ffcb71','#a65f90','#fff0d3']
};
const FEST_HIDE_POSES=new Set(['dino-eat','dino-drink','dino-wash','dino-cry','dino-cry-standing','dino-sick','dino-affection','dino-soften','dino-sorrow','dino-cold','dino-lean','dino-lean-left','dino-lean-right']);
function festiveTexture(scene,theme,scope){
 const key='dm-season-'+theme+'-'+scope;if(scene.textures.exists(key))return key;
 const prop=scope==='prop',tex=scene.textures.createCanvas(key,prop?116:48,prop?112:36),c=tex.getContext(),[shade,mid,gold,pop,milk]=DINO_FESTIVE_PALETTES[theme];
 const oval=(x,y,rx,ry,col)=>{c.fillStyle=col;c.beginPath();c.ellipse(x,y,rx,ry,0,0,Math.PI*2);c.fill();};
 const line=(p,col,w=1.6)=>{c.strokeStyle=col;c.lineWidth=w;c.lineCap='round';c.lineJoin='round';c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.stroke();};
 const shape=(p,col)=>{c.fillStyle=col;c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.fill();};
 const star=(x,y,r,col)=>shape(Array.from({length:10},(_,i)=>{const a=i*Math.PI/5-Math.PI/2,sz=i%2?r*.41:r;return [x+Math.cos(a)*sz,y+Math.sin(a)*sz];}),col);
 function pumpkin(x,y,r){oval(x,y,r,r*.75,shade);oval(x-r*.36,y,r*.59,r*.68,pop);oval(x+r*.36,y,r*.59,r*.68,pop);oval(x,y,r*.55,r*.71,gold);line([[x,y-r*.63],[x+2,y-r*.92],[x+5,y-r]],mid,3);shape([[x-6,y-2],[x-3,y-6],[x-1,y-2]],shade);shape([[x+2,y-2],[x+4,y-6],[x+7,y-2]],shade);line([[x-4,y+3],[x,y+5],[x+5,y+2]],shade,2);}
 function heart(x,y,r){oval(x-r*.26,y-r*.24,r*.46,r*.44,pop);oval(x+r*.26,y-r*.24,r*.46,r*.44,pop);shape([[x-r*.7,y-r*.15],[x+r*.7,y-r*.15],[x,y+r*.84]],pop);oval(x-r*.21,y-r*.34,r*.18,r*.1,milk);}
 function lantern(x,y,r){line([[x,y-r*1.6],[x,y-r]],shade,2);oval(x,y,r,r*1.13,shade);oval(x,y,r*.79,r*.86,pop);oval(x,y,r*.4,r*.87,gold);line([[x-5,y+r*.85],[x+5,y+r*.85]],shade,3);line([[x,y+r],[x,y+r*1.6]],gold,2);}
 if(!prop){
  if(theme==='christmas'){
   shape([[5,25],[11,11],[26,6],[38,16],[42,26]],shade);shape([[8,24],[13,13],[25,8],[37,17],[40,24]],pop);
   line([[11,26],[22,27],[37,25]],shade,6);line([[11,25],[22,26],[37,24]],milk,4.4);oval(30,8,4,4,milk);
  }else if(theme==='halloween'){
   shape([[12,25],[22,6],[26,5],[29,14],[34,25]],shade);shape([[17,24],[23,11],[29,24]],mid);line([[17,22],[30,22]],gold,2.7);oval(24,26,17,3.8,shade);
  }else if(theme==='spring'||theme==='love'||theme==='memorial'){
   shape([[12,24],[15,11],[23,25]],mid);shape([[24,25],[33,11],[34,24]],mid);line([[10,26],[35,26]],shade,5);
   if(theme==='love')heart(24,18,8);else{for(let i=0;i<5;i++){const ang=i*1.26;oval(24+Math.cos(ang)*5,19+Math.sin(ang)*5,4,4,gold);}oval(24,19,3,3,pop);}
  }else{
   shape([[12,26],[24,5],[35,26]],shade);shape([[15,24],[24,9],[32,24]],mid);line([[20,16],[28,19]],gold,2.2);line([[17,22],[31,24]],pop,2.5);star(24,6,5,milk);
  }
 }else{
  oval(58,103,34,6,'#293a3447');
  if(theme==='christmas'){
   line([[58,87],[58,101]],'#715343',8);
   for(const [y,w] of [[48,36],[34,29],[20,20]]){shape([[58,y-12],[58+w,y+38],[58+w*.42,y+44],[58-w*.48,y+42],[58-w,y+38]],shade);shape([[58,y-8],[58+w*.87,y+35],[58+w*.32,y+40],[58-w*.75,y+36]],mid);}
   line([[38,69],[52,76],[67,74],[79,66]],gold,2.2);line([[44,49],[55,54],[70,48]],gold,2.1);
   for(const [x,y,t] of [[43,58,0],[67,59,1],[57,66,0],[50,83,1],[71,82,0],[58,40,1]])oval(x,y,2.8,3,t?milk:pop);
   star(58,13,9,gold);star(58,13,4,milk);
  }else if(theme==='halloween'){
   line([[58,100],[58,48],[58,30],[63,25]],shade,5);lantern(62,34,9);
   pumpkin(35,91,16);pumpkin(63,85,22);pumpkin(88,93,13);star(83,42,4,gold);
  }else if(theme==='spring'){
   for(const [x,y,r,k] of [[32,89,15,mid],[55,80,18,pop],[84,91,14,gold]]){oval(x,y,r,r*1.22,shade);oval(x,y-2,r-2,r*1.15,k);line([[x-r+3,y],[x,y-6],[x+r-3,y]],milk,2.3);oval(x-3,y-10,3,5,'#fff2cf77');}
   line([[15,105],[33,101],[56,105],[85,103],[100,105]],mid,3);
  }else{
   line([[25,102],[31,42]],shade,4);line([[90,102],[85,44]],shade,4);line([[30,43],[46,52],[61,54],[75,51],[85,44]],gold,2);
   if(theme==='lunar'||theme==='memorial'){lantern(42,72,10);lantern(63,78,11);lantern(82,60,8);}
   else if(theme==='love'){heart(41,70,12);heart(65,81,17);heart(83,58,9);}
   else [[33,45,mid],[45,51,pop],[57,54,gold],[69,53,mid],[80,48,pop]].forEach(([x,y,col])=>shape([[x,y],[x+10,y-1],[x+6,y+11]],col));
   for(const [x,y,r] of [[44,98,4],[63,91,7],[83,101,5]])star(x,y,r,theme==='newyear'?milk:gold);
  }
 }
 tex.refresh();return key;
}
function mountFestiveDecor(scene){
 if(!scene?.homeInterior||scene.festiveLayer)return;
 const room=scene.add.image(75,115,'__WHITE').setOrigin(.5,.93).setVisible(false).setScale(.74);scene.homeInterior.add(room);
 const outside=[310,1840,2950,4900,7400,9550,12640].map((x,i)=>scene.add.image(x,GROUND_Y+2,'__WHITE').setOrigin(.5,.93).setScale(i%2?.69:.79).setDepth(1.43).setVisible(false));
 const pet=scene.add.image(0,0,'__WHITE').setOrigin(.5,.8).setDepth(DINO_FRONT_DEPTH+.13).setVisible(false);
 scene.festiveLayer={room,outside,pet,world:'none',outfit:'none'};refreshFestiveDecor(scene,festiveSelection);
}
function refreshFestiveDecor(scene,value){
 const selected=readFestiveSelection(value),layer=scene?.festiveLayer;if(!layer)return;
 if(layer.world!==selected.world){layer.world=selected.world;if(layer.world!=='none'){const key=festiveTexture(scene,layer.world,'prop');layer.room.setTexture(key);layer.outside.forEach(o=>o.setTexture(key));}}
 if(layer.outfit!==selected.pet){layer.outfit=selected.pet;if(layer.outfit!=='none')layer.pet.setTexture(festiveTexture(scene,layer.outfit,'pet'));}
 updateFestiveDecor(scene,'dino-idle');
}
function updateFestiveDecor(scene,pose){
 const layer=scene?.festiveLayer;if(!layer)return;
 const on=layer.world!=='none',indoors=!!homeInside;
 if(layer.lastIndoor!==indoors||layer.lastOn!==on){layer.lastIndoor=indoors;layer.lastOn=on;layer.room.setVisible(on&&indoors);layer.outside.forEach(o=>o.setVisible(on&&!indoors));}
 const show=layer.outfit!=='none'&&!dinoWardrobeEquipped('wool_hat')&&!!player?.active&&player.visible&&!isSleeping&&!FEST_HIDE_POSES.has(pose);
 layer.pet.setVisible(show);if(!show)return;
 const frontal=rexPoses&&(pose==='dino-hello'||pose==='dino-seated'||pose==='dino-sit-down');
 const age=rexAgeIds[ageInfo().stage]??0,dx=frontal?0:[14,21,24,23][age],dy=(frontal?-31:[-35,-39,-44,-43][age]);
 const anchor=petFaceWorld(dx,dy+(pose==='dino-happy'?-2:0)),s=player.scaleX*(age===0?.73:.84);
 layer.pet.setPosition(anchor.x,anchor.y).setScale(s).setRotation(player.rotation).setFlipX(player.flipX);
}

const VOLCANIC_SKY_X=365,VOLCANIC_VENT_Y=220,VOLCANIC_PARALLAX=.042;
const FLY_ART_W=156,FLY_ART_H=120,FLY_ART='/art/neighbors/voladores-95.webp';
let flyArt=null,flyArtRequest=null;
function requestFlyingArt(){
 if(flyArtRequest||typeof Image!=='function')return flyArtRequest;
 flyArtRequest=new Promise(resolve=>{
  const img=new Image();img.decoding='async';
  img.onerror=()=>resolve(null);
  img.onload=()=>{
   if(img.naturalWidth===FLY_ART_W*4&&img.naturalHeight===FLY_ART_H*2)flyArt=img;
   resolve(flyArt);
  };
  img.src=FLY_ART;
 });
 return flyArtRequest;
}
function setPteroArt(scene,bird,phase=2,perched=false){
 const painted='dm-ptero-painted';
 let key=perched?'dm-ptero-perched':'dm-pterosaur-'+phase,frame;
 if(flyArt){
  if(!scene.textures.exists(painted)){
   const t=scene.textures.addImage(painted,flyArt);
   if(t)for(let i=0;i<7;i++)t.add('ptero-'+i,0,i%4*FLY_ART_W,(i>>2)*FLY_ART_H,FLY_ART_W,FLY_ART_H);
  }
  if(scene.textures.exists(painted)){key=painted;frame='ptero-'+(perched?6:phase);}
 }
 if(bird.texture.key===key&&(frame==null||bird.frame.name===frame))return;
 const changedSize=bird.texture.key!==key;
 bird.setTexture(key,frame);
 if(changedSize&&bird.input?.hitArea?.setTo)bird.input.hitArea.setTo(0,0,bird.width,bird.height);
}
function mountVolcanicWildlife(scene){
 const shape=(ctx,pts,color)=>{
  ctx.fillStyle=color;ctx.beginPath();
  pts.forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));ctx.closePath();ctx.fill();
 };
 const line=(ctx,pts,color,width)=>{
  ctx.strokeStyle=color;ctx.lineWidth=width;ctx.lineJoin='round';ctx.lineCap='round';ctx.beginPath();
  pts.forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));ctx.stroke();
 };
 const mountain=scene.textures.createCanvas('dm-volcano',740,250),c=mountain.getContext();
 const slope=[[4,247],[103,209],[167,183],[229,145],[281,99],[321,54],[341,36],[358,45],[378,43],[399,33],[425,55],[467,112],[518,155],[592,194],[666,216],[738,246]];
 const gradient=c.createLinearGradient(0,32,28,246);gradient.addColorStop(0,'#63545d');gradient.addColorStop(.44,'#71666f');gradient.addColorStop(1,'#879d91');
 shape(c,slope,gradient);
 c.save();c.beginPath();slope.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.clip();
 shape(c,[[340,36],[361,48],[333,92],[304,123],[289,168],[203,207],[64,241],[103,211],[220,161]],'#ada3987d');
 shape(c,[[400,33],[429,59],[467,112],[517,157],[646,222],[468,196],[426,172],[398,143],[398,112],[379,78]],'#4947518e');
 shape(c,[[355,104],[366,143],[341,175],[296,204],[261,244],[137,248],[264,207],[314,166],[323,137]],'#5861689a');
 shape(c,[[381,55],[404,98],[408,135],[439,169],[470,226],[353,243],[388,201],[403,161],[378,111]],'#554e56a9');
 for(let i=0;i<38;i++){
  const y=54+(i*53)%173,x=121+(i*97)%486,k=9+(i*19)%54;
  line(c,[[x,y],[x+k*.47,y-3-i%7],[x+k,y-5]],i%3?'#dfcdbd33':'#33323e32',1.8);
 }
 line(c,[[366,49],[374,64],[365,77],[380,96],[373,110],[390,130],[386,148]],'#713936ae',10);
 line(c,[[366,49],[374,64],[365,77],[380,96],[373,110],[390,130]],'#da80559c',4);
 line(c,[[366,49],[374,64],[368,75],[377,90]],'#f7ad70ba',2);
 c.restore();
 shape(c,[[336,40],[343,35],[361,43],[382,42],[399,33],[408,41],[387,52],[360,55],[345,51]],'#4e3f47');
 line(c,[[349,48],[363,51],[384,48],[395,43]],'#cc8d68',3);
 mountain.refresh();
 const smoke=scene.textures.createCanvas('dm-volcano-mist',80,80),p=smoke.getContext();
 const haze=p.createRadialGradient(40,40,4,40,40,39);
 haze.addColorStop(0,'#c7c2b9');haze.addColorStop(.50,'#bbb3ad9c');haze.addColorStop(1,'#b3a5ab00');p.fillStyle=haze;p.fillRect(0,0,80,80);smoke.refresh();
 const range=scene.add.image(VOLCANIC_SKY_X,VOLCANIC_VENT_Y-38,'dm-volcano').setOrigin(.5,0).setScrollFactor(VOLCANIC_PARALLAX,1).setDepth(-7.55).setName('volcano-ridge');
 const smokePuffs=Array.from({length:7},()=>scene.add.image(0,0,'dm-volcano-mist').setScrollFactor(VOLCANIC_PARALLAX,1).setDepth(-7.5).setName('volcanic-smoke'));
 const wingBeats=[-14,-7,0,9,15,7];
 for(let i=0;i<wingBeats.length;i++){
  const t=scene.textures.createCanvas('dm-pterosaur-'+i,124,70),a=t.getContext(),b=wingBeats[i];
  const wing=a.createLinearGradient(39,7,67,58);wing.addColorStop(0,'#be9c7d');wing.addColorStop(1,'#594e5d');
  // Long membrane wings, narrow beak and swept crest, not feathered birds.
  shape(a,[[59,38],[38,27],[21,20+b*.74],[8,22+b],[25,32+b*.65],[38,36+b*.32],[50,44],[61,44]],'#514e63');
  shape(a,[[60,44],[64,30],[77,27],[77,19],[68,9],[84,20],[88,25],[109,34],[89,34],[81,38],[73,45],[57,49],[39,53],[51,44]],'#454353');
  shape(a,[[64,44],[47,34],[31,21+b*.52],[15,11+b],[21,26+b*.79],[37,47+b*.37],[50,50],[55,54],[65,53],[69,46]],wing);
  line(a,[[62,44],[46,35],[31,22+b*.51],[16,12+b]],'#d2b698',2);
  line(a,[[34,27+b*.48],[40,42+b*.31],[49,47]],'#766173a5',1.5);
  shape(a,[[64,37],[79,29],[88,27],[110,33],[91,35],[79,39],[70,48]],'#917675');
  shape(a,[[73,33],[84,29],[105,33],[84,34]],'#b9a096');
  a.fillStyle='#efe2b3';a.fillRect(82,29,2.5,2.5);
  t.refresh();
 }
 const flock=[.98,.83,.72].map((scale,i)=>scene.add.image(0,0,'dm-pterosaur-2').setScale(scale).setOrigin(.5).setScrollFactor(VOLCANIC_PARALLAX,1).setDepth(-4.42+i*.04).setName('pterosaur-'+i));
 scene.volcanicWildlife={range,smokePuffs,flock,shelter:0};
}
function volcanicFlightFrame(clock,wind,shelter,i,quiet=false){
 const cycle=[12000,15000,20000][i],phase=(clock%cycle)/cycle*Math.PI*2+i*.57;
 const wx=VOLCANIC_SKY_X+Math.cos(phase)*162+(i-1)*63+wind*57;
 const wy=246+Math.sin(phase*2+i*.44)*22+i*12-wind*12;
 const beat=Math.floor(((clock+i*262)%1630)/102);
 return {
  x:wx+(VOLCANIC_SKY_X+104+i*23-wx)*shelter, y:wy+(322+i*7-wy)*shelter,
  flip:Math.sin(phase)>0, flap:quiet||beat>=6?2:[0,1,2,3,4,5][beat],
  alpha:Math.max(0,1-Math.max(0,shelter-.64)/.36), tilt:quiet?0:Math.sin(phase*2)*.072
 };
}
function updateVolcanicWildlife(scene,time,delta){
 const group=scene.volcanicWildlife;if(!group)return;
 const visible=!homeInside&&!plotReturn;
 group.range.setVisible(visible);
 if(!visible){for(const o of group.smokePuffs.concat(group.flock))o.setVisible(false);return;}
 const distantAlpha=1-(scene.lavaTrail?.backdrop.alpha??0)*(scene.lavaTrail?.backdrop.visible?1:0);
 group.range.setAlpha(distantAlpha);
 const clock=worldWeatherClock(),w=localWeather,wind=windAlongTrail(w,time,550),quiet=reduceWindMotion(scene);
 const weatherCode=Number(w?.weather_code)||0;
 const seekShelter=dinoRainNow(w)||[71,73,75,77,85,86,95,96,99].includes(weatherCode)||(w?.wind_speed_10m??0)>=55;
 group.shelter+=((seekShelter?1:0)-group.shelter)*Math.min(.10,Math.max(0,delta)/680);
 const dark=worldSceneLight?.isDay===false;
 group.smokePuffs.forEach((smoke,i)=>{
  const progress=quiet?i/7:((clock+i*960)%6850)/6850;
  smoke.setVisible(true).setPosition(VOLCANIC_SKY_X+5+progress*(17+wind*152),VOLCANIC_VENT_Y+8-progress*97)
   .setScale(.25+progress*.95,.18+progress*.63).setAlpha(Math.sin(progress*Math.PI)*(dark?.48:.73)*distantAlpha);
 });
 group.flock.forEach((bird,i)=>{
  const f=volcanicFlightFrame(clock,wind,group.shelter,i,quiet);
  bird.setVisible(f.alpha>.035).setPosition(f.x,f.y).setFlipX(f.flip).setRotation(f.tilt).setAlpha(f.alpha*(dark?.72:.94));
  setPteroArt(scene,bird,f.flap);
 });
}

const VOLCANO_LOOKOUT_X=10875,LAVA_OBSIDIAN_X=11460,LAVA_ZONE_START=10535,LAVA_MOUTH_X=11145,LAVA_EXIT_X=11800;
function inLavaTunnel(x){return !homeInside&&!plotReturn&&Number.isFinite(x)&&x>LAVA_MOUTH_X+106&&x<LAVA_EXIT_X-64;}
function mountLavaTrail(scene){
 const W=LAVA_EXIT_X-LAVA_MOUTH_X;
 const paint=(name,w,h,draw)=>{const t=scene.textures.createCanvas(name,w,h);draw(t.getContext());t.refresh();};
 const poly=(c,p,color)=>{c.fillStyle=color;c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.fill();};
 const line=(c,p,color,w)=>{c.strokeStyle=color;c.lineWidth=w;c.lineCap='round';c.lineJoin='round';c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.stroke();};
 const lamp=(c,x,y,r,color)=>{const g=c.createRadialGradient(x,y,0,x,y,r);g.addColorStop(0,color);g.addColorStop(1,'#ff934800');c.fillStyle=g;c.fillRect(x-r,y-r,2*r,2*r);};
 paint('dm-lava-tunnel',W,424,c=>{
  const rim=[[0,420],[24,333],[70,206],[143,144],[168,81],[240,60],[302,25],[434,42],[523,66],[575,151],[618,241],[W,420]];
  const rock=c.createLinearGradient(0,20,0,420);rock.addColorStop(0,'#705a6b');rock.addColorStop(.51,'#4e414f');rock.addColorStop(1,'#322b39');
  poly(c,rim,rock);
  poly(c,[[62,413],[104,299],[154,244],[190,167],[259,118],[337,108],[432,111],[484,155],[548,190],[600,303],[622,413]],'#241f32');
  poly(c,[[113,415],[182,342],[218,301],[285,281],[355,318],[403,269],[485,277],[544,348],[575,419]],'#382638');
  poly(c,[[83,418],[150,321],[167,260],[208,220],[245,216],[218,301],[207,357],[183,423]],'#4e3b46');
  poly(c,[[543,416],[510,348],[487,242],[463,188],[495,181],[552,265],[566,311],[603,417]],'#58434a');
  lamp(c,166,382,149,'#ed613874');lamp(c,494,395,192,'#fc7d494c');
  for(let i=0;i<21;i++){
   const x=126+(i*61)%438,y=160+(i*79)%249,v=13+(i*17)%47;
   line(c,[[x,y],[x+v*.45,y-8],[x+v,y-14]],i%4?'#a17c7557':'#dfa37c68',1.8);
  }
  for(const [x,y,w,h] of [[152,240,41,52],[216,160,50,73],[291,120,40,49],[366,114,52,81],[451,141,52,61],[503,180,52,48]]){
   poly(c,[[x-w/2,y],[x+w/2,y-9],[x+3,y+h]],'#584552');
   poly(c,[[x-w/2,y],[x+3,y+h],[x-8,y+13]],'#9a6d60a6');
  }
  line(c,[[157,344],[169,329],[179,341],[193,329],[204,337]],'#cf6747',2);
  line(c,[[491,363],[478,347],[489,320],[480,309]],'#e58456',2);
 });
 paint('dm-lava-bridge',W,172,c=>{
  const lava=c.createLinearGradient(0,31,0,157);
  lava.addColorStop(0,'#9b3b32');lava.addColorStop(.25,'#fe7d3f');lava.addColorStop(.55,'#ee592d');lava.addColorStop(1,'#5d3441');
  poly(c,[[0,38],[81,26],[135,29],[247,18],[390,25],[500,23],[585,32],[W,45],[W,171],[0,171]],lava);
  for(let i=0;i<32;i++){
   const x=20+(i*79)%610,y=48+(i*49)%117,k=11+(i*19)%47;
   line(c,[[x,y],[x+k*.47,y-3],[x+k,y]],i%3?'#ffc36586':'#9544349c',i%3===0?3:2);
  }
  poly(c,[[0,33],[23,19],[91,14],[168,18],[221,14],[297,18],[397,14],[491,17],[577,15],[624,19],[W,33],[W,45],[600,49],[525,44],[449,50],[290,46],[175,48],[88,43],[0,46]],'#62485a');
  poly(c,[[0,24],[56,20],[99,16],[171,19],[224,15],[309,19],[397,15],[496,18],[570,16],[620,20],[W,24],[W,34],[0,34]],'#ab8a7f');
  for(let i=0;i<14;i++){const x=20+i*46;line(c,[[x,23],[x+3,33],[x-2,46]],'#6c5260',1.7);}
  c.globalCompositeOperation='destination-in';
  const fade=c.createLinearGradient(0,0,W,0);fade.addColorStop(0,'#0000');fade.addColorStop(.12,'#000');fade.addColorStop(.88,'#000');fade.addColorStop(1,'#0000');
  c.fillStyle=fade;c.fillRect(0,0,W,172);c.globalCompositeOperation='source-over';
 });
 paint('dm-volcano-lookout',404,110,c=>{
  const stone=c.createLinearGradient(0,10,0,94);stone.addColorStop(0,'#ad8b81');stone.addColorStop(1,'#6b555e');
  for(let i=0;i<7;i++){
   const x=26+i*57,y=72-(i%3)*3;
   poly(c,[[x-24,y+18],[x-25,y-4],[x-15,y-16],[x+16,y-14],[x+23,y-7],[x+26,y+16]],stone);
   line(c,[[x-17,y-13],[x+16,y-12],[x+21,y-7]],'#d2a894',2);
  }
  for(const x of [30,107,200,293,366]){
   poly(c,[[x-9,90],[x-15,37],[x-7,25],[x+10,27],[x+16,40],[x+12,91]],stone);
   line(c,[[x-9,36],[x-5,28],[x+8,29]],'#c5a199',2);
  }
  line(c,[[30,39],[107,45],[200,48],[293,44],[366,40]],'#52404c',4);
  line(c,[[30,38],[107,44],[200,47],[293,43],[366,39]],'#ceaf92',1.5);
 });
 const backdrop=scene.add.image(VOLCANO_LOOKOUT_X+49,166,'dm-volcano').setScale(1.37).setOrigin(.5,0).setDepth(-5.3).setName('volcano-near-view');
 const nearPuffs=Array.from({length:5},()=>scene.add.image(0,0,'dm-volcano-mist').setDepth(-5.27).setVisible(false));
 const lookout=scene.add.image(VOLCANO_LOOKOUT_X,GROUND_Y+3,'dm-volcano-lookout').setOrigin(.5,1).setDepth(.94).setName('volcano-lookout');
 const wall=scene.add.image(LAVA_MOUTH_X,GROUND_Y-414,'dm-lava-tunnel').setOrigin(0).setDepth(.86).setName('lava-cave-wall');
 const bridge=scene.add.image(LAVA_MOUTH_X,GROUND_Y-24,'dm-lava-bridge').setOrigin(0).setDepth(1.27).setName('lava-cave-bridge');
 const sparks=scene.add.graphics().setDepth(1.29).setName('lava-cave-embers');
 const token=scene.add.graphics({x:LAVA_OBSIDIAN_X,y:GROUND_Y-13}).setDepth(4.5).setName('lava-obsidian');
 token.fillStyle(0x282239,1);token.fillTriangle(-15,8,2,-16,11,8);token.fillTriangle(-7,8,12,-9,21,8);
 token.fillStyle(0x8d79a2,1);token.fillTriangle(-8,6,2,-13,4,0);token.fillTriangle(10,4,12,-7,15,4);
 token.lineStyle(2,0xf1af81,.9);token.lineBetween(-6,-1,1,-11);
 const tokenHit=scene.add.zone(LAVA_OBSIDIAN_X,GROUND_Y-19,64,42).setDepth(4.51).setInteractive({useHandCursor:true});
 tokenHit.input.enabled=false;
 tokenHit.on('pointerdown',(_ptr,_x,_y,event)=>{
  if(nearbyInteractionTarget(scene)?.key!=='obsidian')return;
  event?.stopPropagation?.();discoverObsidian(scene);
 });
 scene.lavaTrail={backdrop,nearPuffs,lookout,wall,bridge,sparks,token,tokenHit,next:0};
 for(const o of [backdrop,lookout,wall,bridge,sparks,token])o.setVisible(false);
}
function updateLavaTrail(scene,time){
 const f=scene.lavaTrail;if(!f||!player?.active)return;
 const x=player.x,open=!homeInside&&!plotReturn;
 const near=open&&x>LAVA_ZONE_START-620&&x<LAVA_EXIT_X+700,core=near&&x>LAVA_MOUTH_X-520;
 const nearView=near?Math.max(0,Math.min(1,(x-(LAVA_ZONE_START-520))/520,(LAVA_EXIT_X+540-x)/540)):0;
 f.backdrop.setVisible(nearView>.01).setAlpha(nearView);f.lookout.setVisible(near);
 const lite=lighterDinoEffects(),plumeWind=near?windAlongTrail(localWeather,time,220):0,plumeClock=near?worldWeatherClock():0,still=lite||reduceWindMotion(scene);
 for(let i=0;i<f.nearPuffs.length;i++){
  const smoke=f.nearPuffs[i];smoke.setVisible(nearView>.01&&(!lite||i<2));
  if(!smoke.visible)continue;
  const phase=lite?(i+1)/3:still?i/5:((plumeClock+i*1230)%6200)/6200;
  smoke.setPosition(VOLCANO_LOOKOUT_X+55+phase*(18+plumeWind*133),222-phase*128)
   .setScale(.28+phase*1.2,.19+phase*.88).setAlpha(Math.sin(phase*Math.PI)*nearView*.70);
 }
 f.wall.setVisible(core);f.bridge.setVisible(core);f.sparks.setVisible(core);
 f.token.setVisible(core&&!careMemory.albumObsidian);
 if(!core)return;
 if(lite!==f.lite||time>=f.next){
  f.lite=lite;f.next=time+(lite?170:55);f.sparks.clear();const quiet=lite||reduceWindMotion(scene),count=lite?4:10;
  for(let i=0;i<count;i++){const p=quiet?(i+1)/(count+1):((time+i*277)%2600)/2600;
   const ex=LAVA_MOUTH_X+54+(i*71)%537+Math.sin(p*5+i)*9,ey=GROUND_Y+72-p*(17+(i%3)*9);
   f.sparks.fillStyle(i%2?0xffba70:0xffe6a3,Math.sin(p*Math.PI)*.74);f.sparks.fillCircle(ex,ey,1.3+(i%3)*.65);
  }
  f.token.setAlpha(quiet?1:.86+Math.sin(time/210)*.14);
 }
}
function nearObsidian(x){return Math.abs(x-LAVA_OBSIDIAN_X)<=110;}
function canDiscoverObsidian(scene){
 return !!(scene?.lavaTrail?.token.visible&&player?.active&&player.body?.blocked.down&&
  !careMemory.albumObsidian&&!homeInside&&!plotReturn&&!isSleeping&&!scene.scooter&&
  scene.mapRoute==null&&nearObsidian(player.x)&&Math.abs(player.body.velocity.x)<48);
}
function discoverObsidian(scene){
 if(!canDiscoverObsidian(scene))return;
 notePetInteraction();stopDinoReunion(scene);autoWalkDirection=0;autoWalkUntil=0;
 player.setVelocityX(0).setAccelerationX(0).setFlipX(player.x>LAVA_OBSIDIAN_X);
 careMemory={...careMemory,albumObsidian:careCalendarDay()};scene.lavaTrail.token.setVisible(false);
 scene.createPickupSpark(LAVA_OBSIDIAN_X,GROUND_Y-19,0xf2bc9e);
 toast('🪨 Encontrasteis obsidiana. El recuerdo queda en el álbum.');
 renderDinoAlbum();saveProgress();updateNearbyInteractionHint(scene,scene.time.now);
}

const BRACHIOSAUR_LOOP_MS=56000,LAKE_HERD_WATCH_X=1280;
const BRACHIOSAURS=Object.freeze([
 {pasture:1360,bank:1153,cover:1340,y:GROUND_Y-14,scale:1.04,tint:0xffffff,lag:0,form:'banded'},
 {pasture:1464,bank:1211,cover:1440,y:GROUND_Y-18,scale:.91,tint:0xffffff,lag:1120,form:'spotted'},
 {pasture:1412,bank:1183,cover:1395,y:GROUND_Y-8,scale:.64,tint:0xffffff,lag:2050,form:'calf',calf:true}
]);
// This herd uses the same illustrated Diplodocus model and gait as Nube.
const HERD_ART='/art/neighbors/manada-nube-94.webp',HERD_ART_W=288,HERD_ART_H=224,HERD_ART_BASE=170,HERD_ART_COLS=4;
const HERD_ART_ROWS=[5,5,7],HERD_ART_COUNTS=[17,17,25];
const HERD_DRINK_CONTACT=[[236,177],[238,182],[229,172]];
let herdArt=null,herdArtRequest=null,herdArtFailed=false;
function requestBrachiosaurArt(){
 if(herdArtRequest||typeof Image!=='function')return herdArtRequest;
 herdArtRequest=new Promise(resolve=>{
  const img=new Image();img.decoding='async';
  const checked=Math.max(0,HERD_ART_ROWS.reduce((a,b)=>a+b,0));
  const timeout=setTimeout(()=>{herdArtFailed=true;resolve(null);},4000);
  img.onerror=()=>{clearTimeout(timeout);herdArtFailed=true;resolve(null);};
  img.onload=()=>{
   clearTimeout(timeout);
   if(img.naturalWidth!==HERD_ART_W*HERD_ART_COLS||img.naturalHeight!==HERD_ART_H*checked){herdArtFailed=true;resolve(null);return;}
   herdArt=img;resolve(img);
  };
  img.src=HERD_ART;
 });
 return herdArtRequest;
}
function installHerdArtwork(scene){
 const h=scene.brachiosaurHerd;if(!h||h.illustrated||!herdArt)return;
 const key='dm-herd-illustrated',tex=scene.textures.exists(key)?scene.textures.get(key):scene.textures.addImage(key,herdArt);
 if(!tex)return;
 let offset=0;
 BRACHIOSAURS.forEach((s,i)=>{
  for(let n=0;n<HERD_ART_COUNTS[i];n++){
   const name=s.form+'-'+n;
   if(!tex.has(name))tex.add(name,0,(n%HERD_ART_COLS)*HERD_ART_W,(offset+Math.floor(n/HERD_ART_COLS))*HERD_ART_H,HERD_ART_W,HERD_ART_H);
  }
  offset+=HERD_ART_ROWS[i];
 });
 h.illustrated=true;
 for(const m of h.members)m.sprite.setTexture(key,m.spec.form+'-13').setOrigin(.5,HERD_ART_BASE/HERD_ART_H);
}
function makeBrachiosaurAtlas(scene,form){
 const calf=form==='calf',round=form==='spotted';
 const W=216,H=192,cols=4,baseY=179,count=calf?25:17;
 const key='dm-brachiosaur-'+form;
 const atlas=scene.textures.createCanvas(key,W*cols,H*Math.ceil(count/cols)),c=atlas.getContext();
 const shape=(draw,fill,outline=null)=>{
  c.beginPath();draw();
  if(fill){c.closePath();c.fillStyle=fill;c.fill();}
  if(outline){c.strokeStyle=outline;c.lineWidth=2;c.lineJoin='round';c.lineCap='round';c.stroke();}
 };
 for(let i=0;i<count;i++){
  const ox=i%cols*W,oy=Math.floor(i/cols)*H;
  c.save();c.translate(ox,oy);
  const trotting=calf&&i>=16&&i<24,blinking=i===(calf?24:16);
  const walking=i<8||trotting,grazing=i>=13&&i<16||blinking,step=walking?(i%8)*Math.PI/4:0;
  const bend=walking||grazing?0:[0,.27,.54,.79,1][i-8],chew=grazing&&!blinking?i-14:0;
  const bob=walking?Math.cos(step*2)*(trotting?4:2):chew*.7,sway=walking?Math.sin(step)*(trotting?8:5):chew;
  const hx=153+18*bend+(grazing?3+chew*1.6:0)+(calf&&!bend?2:round?-6*(1-bend):0);
  const hy=44+114*bend+(grazing?-10+chew*4:0)+bob+(calf?8*(1-bend):round?-8*(1-bend):3*(1-bend));
  const hide=c.createLinearGradient(64,95,111,164);
  hide.addColorStop(0,calf?'#c4b585':round?'#b8c395':'#8fae8a');hide.addColorStop(.45,calf?'#9b9d71':round?'#889d7b':'#58877b');hide.addColorStop(1,calf?'#5c7767':round?'#506b59':'#36584f');
  const neck=c.createLinearGradient(106,0,152,162);
  neck.addColorStop(0,calf?'#d8c99a':round?'#cbd09c':'#a4bf9e');neck.addColorStop(.58,calf?'#aab583':round?'#9ba87d':'#6e9a87');neck.addColorStop(1,calf?'#6c8b73':round?'#657e62':'#426d60');
  const leg=(x,phase,far)=>{
   const stride=walking?Math.sin(phase)*(trotting?15:calf?10:14):0,lift=walking?Math.max(0,Math.cos(phase))*(trotting?13:8):0,foot=baseY-lift-(far?3:0);
   shape(()=>{c.moveTo(x-7,124+bob);c.quadraticCurveTo(x+7,117+bob,x+12,129+bob);c.lineTo(x+8+stride*.6,152-lift*.45);
    c.lineTo(x+8+stride,foot-6);c.quadraticCurveTo(x+15+stride,foot-5,x+15+stride,foot);c.lineTo(x-5+stride,foot);c.lineTo(x-9+stride,foot-6);c.lineTo(x-7+stride*.5,152-lift*.4);},far?'#45685f':'#729278','#39574e');
   c.fillStyle=far?'#7b907b':'#b0b491';c.fillRect(x+6+stride,foot-4,2.4,2.8);c.fillRect(x+10+stride,foot-4,2.4,2.8);
  };
  leg(67,step+Math.PI,true);leg(111,step,true);
  shape(()=>{c.moveTo(64,123+bob);c.bezierCurveTo(42,130+bob,28,139+sway,10,128+sway);
   c.bezierCurveTo(25,150+sway,45,145+bob,67,140+bob);c.quadraticCurveTo(75,132,64,123+bob);},'#668d77','#39574e');
  shape(()=>{c.moveTo(54,128+bob);c.bezierCurveTo(59,109+bob,85,101+bob,103,103+bob);
   c.bezierCurveTo(118,102+bob,133,109+bob,132,126+bob);c.bezierCurveTo(129,147+bob,109,155+bob,88,153+bob);c.bezierCurveTo(70,153+bob,54,143+bob,54,128+bob);},hide,'#39574e');
  shape(()=>{c.moveTo(63,138+bob);c.bezierCurveTo(80,145+bob,108,143+bob,121,133+bob);c.quadraticCurveTo(114,154+bob,83,151+bob);c.quadraticCurveTo(70,150+bob,63,138+bob);},'#afb48a8e');
  shape(()=>{c.moveTo(100,111+bob);c.bezierCurveTo(114+bend*13,91+bend*15+bob,hx-16,hy+28,hx-5,hy+1);
   c.quadraticCurveTo(hx+5,hy-2,hx+4,hy+9);c.bezierCurveTo(hx,hy+23,127+bend*18,126+bend*8+bob,120,128+bob);c.quadraticCurveTo(108,132+bob,100,111+bob);},neck,'#39574e');
  shape(()=>{c.moveTo(114,117+bob);c.bezierCurveTo(126+bend*8,104+bob,hx-4,hy+19,hx+3,hy+7);c.bezierCurveTo(hx-1,hy+24,130+bend*16,126+bend*4+bob,120,128+bob);},'#b5bc9395');
  if(!calf&&!round){
   for(let j=0;j<4;j++){
    const a=67+j*11,b=121+bob-Math.sin(j*.55)*9;
    shape(()=>{c.moveTo(a-4,b-3);c.quadraticCurveTo(a+3,b-4,a+4,b+1);
     c.quadraticCurveTo(a+6,b+7,a+2,b+14);c.quadraticCurveTo(a-1,b+3,a-4,b-3);},'#2d5a5088');
   }
  }else{
   for(let j=0;j<7;j++){
    c.fillStyle=round?(j%2?'#f3d9a1bf':'#dfcf9ccb'):(j%3?'#466b5e66':'#e0c99979');
    c.beginPath();c.ellipse(62+j*8,119+bob-Math.sin(j*.47)*8,round?2.8+j%3:2.3+(j%3)*1.3,1.9+(j%2),-.35,0,Math.PI*2);c.fill();
   }
   if(round)for(let j=1;j<=4;j++){
    const a=120+(hx-119)*j/6,b=103+(hy-97)*j/6;
    c.fillStyle='#efe0ab90';c.beginPath();c.ellipse(a,b,1.9+(.32*j),2.3,-.25,0,Math.PI*2);c.fill();
   }
  }
  leg(63,step,false);leg(108,step+Math.PI,false);
  if(calf){
   shape(()=>{c.moveTo(hx-12,hy+3);c.bezierCurveTo(hx-15,hy-8,hx-6,hy-17,hx+4,hy-16);
    c.quadraticCurveTo(hx+14,hy-17,hx+18,hy-8);c.quadraticCurveTo(hx+24,hy-8,hx+27,hy-2);
    c.quadraticCurveTo(hx+29,hy+7,hx+21,hy+11);c.quadraticCurveTo(hx+4,hy+17,hx-7,hy+10);
    c.quadraticCurveTo(hx-11,hy+8,hx-12,hy+3);},'#b8b786','#40574d');
   shape(()=>{c.moveTo(hx+2,hy+7);c.quadraticCurveTo(hx+9,hy+1,hx+18,hy+1);c.quadraticCurveTo(hx+27,hy+1,hx+26,hy+5);
    c.quadraticCurveTo(hx+22,hy+13,hx+9,hy+12);c.quadraticCurveTo(hx+4,hy+12,hx+2,hy+7);},'#dfc998');
   shape(()=>{c.moveTo(hx+8,hy+8);c.quadraticCurveTo(hx+17,hy+10+chew,hx+24,hy+4+chew);},null,'#56604d');
   c.fillStyle='#78855e';c.beginPath();c.ellipse(hx+23,hy-3,1.8,1.15,.18,0,Math.PI*2);c.fill();
   c.fillStyle='#e2b685';c.beginPath();c.ellipse(hx+2,hy+5.8,3.8,2.1,0,0,Math.PI*2);c.fill();
   if(blinking){
    shape(()=>{c.moveTo(hx+2,hy-4);c.quadraticCurveTo(hx+7,hy+1,hx+13,hy-5);},null,'#40574d');
   }else{
    c.fillStyle='#fff3c9';c.beginPath();c.ellipse(hx+7,hy-5,6.1,bend>.82?3.7:5.7,-.11,0,Math.PI*2);c.fill();
    c.fillStyle='#314641';c.beginPath();c.ellipse(hx+8.8,hy-5,3.7,bend>.82?3:4.7,0,0,Math.PI*2);c.fill();
    c.fillStyle='#fff9e8';c.beginPath();c.arc(hx+8,hy-7,1.4,0,Math.PI*2);c.fill();
   }
   shape(()=>{c.moveTo(hx+1,hy-12);c.quadraticCurveTo(hx+5,hy-15,hx+12,hy-12);},null,'#777e56');
  }else{
   if(round){
    shape(()=>{c.moveTo(hx-9,hy+6);c.bezierCurveTo(hx-16,hy-4,hx-7,hy-15,hx+4,hy-15);
     c.quadraticCurveTo(hx+11,hy-16,hx+14,hy-8);c.quadraticCurveTo(hx+24,hy-7,hx+24,hy+1);
     c.bezierCurveTo(hx+24,hy+12,hx+1,hy+14,hx-9,hy+6);},'#b9c597','#465e4d');
   }else{
    shape(()=>{c.moveTo(hx-10,hy+4);c.quadraticCurveTo(hx-13,hy-7,hx-4,hy-11);
     c.quadraticCurveTo(hx+6,hy-16,hx+10,hy-15);c.quadraticCurveTo(hx+16,hy-14,hx+16,hy-7);
     c.lineTo(hx+25,hy-5);c.quadraticCurveTo(hx+30,hy-2,hx+27,hy+7);
     c.quadraticCurveTo(hx+10,hy+14,hx-10,hy+4);},'#9cb79a','#31574c');
   }
   shape(()=>{c.moveTo(hx-1,hy+7);c.quadraticCurveTo(hx+10,hy+2,hx+(round?21:25),hy+3);
    c.quadraticCurveTo(hx+17,hy+12,hx-1,hy+7);},round?'#e1d4a3':'#acc59d');
   shape(()=>{c.moveTo(hx+3,hy+7);c.quadraticCurveTo(hx+12,hy+8+chew,hx+(round?21:25),hy+3+chew);},null,'#496256');
   if(blinking)shape(()=>{c.moveTo(hx+1,hy-5);c.quadraticCurveTo(hx+6,hy-1,hx+12,hy-5);},null,'#365648');
   else{
    c.fillStyle='#f6e8bc';c.beginPath();c.ellipse(hx+6,hy-5,round?5.7:5.1,round?4.7:3.4,0,0,Math.PI*2);c.fill();
    c.fillStyle='#31453e';c.beginPath();c.arc(hx+7.5,hy-5,round?2.9:2.55,0,Math.PI*2);c.fill();
    c.fillStyle='#fff4db';c.beginPath();c.arc(hx+7,hy-6,1,0,Math.PI*2);c.fill();
   }
   c.fillStyle='#39574e';c.fillRect(hx+(round?18:22),hy-2,2.4,1.8);
  }
  c.restore();atlas.add(i,0,ox,oy,W,H);
 }
 atlas.refresh();return {key,originY:baseY/H};
}
function mountBrachiosaurHerd(scene){
 const members=BRACHIOSAURS.map((spec,i)=>{
  const sprite=scene.add.image(spec.pasture,spec.y,'__DEFAULT').setScale(spec.scale).setDepth(2.84+spec.y*.001).setName('brachiosaur-'+(i+1)).setVisible(false);
  const shade=scene.add.ellipse(spec.pasture,spec.y+1,111*spec.scale,13*spec.scale,0x263e39,.22).setDepth(1.33+i*.006).setVisible(false);
  const rgb=spec.tint,nightTint=(((rgb>>16&255)*.78)|0)<<16|((((rgb>>8&255)*.83)|0)<<8)|(((rgb&255)*.88)|0);
  return {spec,sprite,shade,nightTint,lit:null,contact:HERD_DRINK_CONTACT[i]};
 });
 scene.brachiosaurHerd={members,water:scene.add.graphics().setDepth(1.38).setVisible(false).setName('brachiosaur-drinking-ripple'),cover:null,watchSince:null,startedLooking:null,illustrated:false,fallback:false};
}
function brachiosaurHabit(clock,spec,shelter=0,quiet=false){
 const t=((clock-spec.lag)%BRACHIOSAUR_LOOP_MS+BRACHIOSAUR_LOOP_MS)%BRACHIOSAUR_LOOP_MS;
 const ease=v=>v*v*(3-2*v);
 const outgoing=t>=13000&&t<22300,returning=t>=39900&&t<52000;
 const water=t>=22300&&t<39900;
 const progress=outgoing?(t-13000)/9300:returning?(t-39900)/12100:0;
 // The calf starts cautiously, then closes the gap without a positional jump.
 const pace=spec.calf?ease(progress*progress):ease(progress);
 const toBank=t<13000?0:outgoing?pace:t<39900?1:returning?1-pace:0;
 const x=spec.pasture+(spec.bank-spec.pasture)*toBank;
 const sip=water?Math.min(1,(t-22300)/1600,(39900-t)/1450):0;
 const moving=outgoing||returning;
 const trot=spec.calf&&moving&&progress>.48&&progress<.87&&shelter<.18;
 const blinkCycle=spec.calf?3850:spec.form==='spotted'?4870:5230;
 const blink=!moving&&!water&&t%blinkCycle>blinkCycle-160;
 let frame=moving?(quiet?1:trot?16+Math.floor(t/77)%8:Math.floor(t/(spec.calf?110:spec.form==='spotted'?128:147))%8):water?8+Math.round(sip*4):quiet?14:blink?(spec.calf?24:16):13+Math.floor(t/580)%3;
 if(shelter>.28&&Math.abs(spec.cover-x)>16)frame=shelter<.96?(quiet?1:Math.floor(t/136)%8):14;
 return {x:x+(spec.cover-x)*shelter,frame,faceLeft:shelter>.28?false:!returning,drinking:sip>.94&&shelter<.14};
}
function updateBrachiosaurHerd(scene,time,delta){
 const h=scene.brachiosaurHerd;if(!h||!player)return;
 const visible=!homeInside&&!plotReturn&&player.x>230&&player.x<2370;
 if(!visible){for(const m of h.members){m.sprite.setVisible(false);m.shade.setVisible(false);}h.water.setVisible(false);h.watchSince=null;return;}
 if(!h.illustrated){
  if(herdArt)installHerdArtwork(scene);
  else if(!h.fallback){
   h.startedLooking??=time;
   if(!herdArtFailed&&time-h.startedLooking<1050)return;
   h.fallback=true;
   for(const m of h.members){const art=makeBrachiosaurAtlas(scene,m.spec.form);m.sprite.setTexture(art.key,13).setOrigin(.5,art.originY);}
  }
 }
 const clock=worldWeatherClock(),quiet=reduceWindMotion(scene),dark=worldSceneLight?.isDay===false;
 const rainCover=!!localWeather&&!!lakeHerdWeatherBlock(localWeather);
 if(h.cover===null)h.cover=rainCover?1:0;
 else h.cover+=((rainCover?1:0)-h.cover)*Math.min(.10,Math.max(0,delta)/2100);
 h.water.clear().setVisible(true);
 let watching=false;h.drinking=false;
 for(const member of h.members){
  const {spec,sprite,shade,nightTint}=member;
  const b=brachiosaurHabit(clock,spec,h.cover,quiet),seen=Math.abs(player.x-b.x)<870;
  sprite.setVisible(seen);shade.setVisible(seen);if(!seen)continue;
  sprite.setPosition(b.x,spec.y).setFlipX(b.faceLeft);shade.setX(b.x);
  if(member.lit!==dark){member.lit=dark;sprite.setTint(dark?nightTint:spec.tint);}
  const pose=h.illustrated?spec.form+'-'+b.frame:b.frame;
  if(sprite.frame.name!==pose)sprite.setFrame(pose);
  if(!b.drinking)continue;
  h.drinking=true;
  const side=b.faceLeft?-1:1;
  const mouthX=Math.min(LAKE_WATER_RIGHT-9,b.x+side*(h.illustrated?member.contact[0]-HERD_ART_W*.5:spec.calf?86:spec.form==='spotted'?83:88)*spec.scale);
  const sipY=h.illustrated?Math.min(LAKE_SURFACE_Y-1,Math.max(LAKE_SURFACE_Y-3,spec.y+(member.contact[1]-HERD_ART_BASE)*spec.scale)):LAKE_SURFACE_Y-2;
  for(let ring=0;ring<2;ring++){
   const k=quiet?.38+ring*.24:((clock+ring*510+spec.lag)%1150)/1150;
   h.water.lineStyle(1.4,0xc0e8dd,(1-k)*.52);h.water.strokeEllipse(mouthX,sipY,6+k*40,2+k*8);
  }
  if(Math.abs(player.x-b.x)<230&&Math.abs(player.body.velocity.x)<48&&!isSleeping)watching=true;
 }
 if(!watching||scene.lakeHerdWatch||careMemory.albumHerd){h.watchSince=null;return;}
 h.watchSince??=time;
 if(time-h.watchSince>1050){
  careMemory={...careMemory,albumHerd:careCalendarDay()};renderDinoAlbum();saveProgress();
  toast('🦕 Visteis a la manada beber en el lago. Queda en el álbum.');
 }
}

function lakeHerdWeatherBlock(weather){
 if(!weather)return 'Clima del valle sin confirmar';
 if(dinoRainNow(weather))return 'La manada se refugia cuando llueve';
 if((weather.wind_speed_10m??0)>=55)return 'La manada se refugia del viento';
 return '';
}
function nearLakeHerdWatch(x){return x>=1184&&Math.abs(x-LAKE_HERD_WATCH_X)<=96;}
function canWatchLakeHerd(scene){
 return !!(scene?.brachiosaurHerd?.members[0]?.sprite.visible&&player?.active&&player.body?.blocked.down&&
  !homeInside&&!plotReturn&&!isSleeping&&!petLife.sick&&!scene.scooter&&!scene.bedWalk&&!scene.lakeStone&&
  !scene.neighborGame&&!scene.pendingNeighborGame&&!isCoopFossilOpen()&&scene.mapRoute==null&&
  !specialAnim&&Date.now()>=(scene.careBeatUntil??0)&&
  meters.energy>=20&&meters.hunger>=20&&meters.thirst>=20&&nearLakeHerdWatch(player.x)&&
  !lakeHerdWeatherBlock(localWeather)&&scene.brachiosaurHerd.cover<.22);
}
function startLakeHerdWatch(scene){
 if(!canWatchLakeHerd(scene)||scene.lakeHerdWatch||scene.time.now<(scene.nextLakeHerdWatch??0))return;
 notePetInteraction();stopDinoReunion(scene);touchDirection=0;resetEdgeSteering();autoWalkDirection=0;autoWalkUntil=0;
 player.setAccelerationX(0);player.setVelocityX(0);
 scene.greetingUntil=0;scene.greetingPending=false;scene.petComfortAt=null;
 scene.lakeHerdWatch={at:scene.time.now,recorded:false};
 nextAutoBehavior=Math.max(nextAutoBehavior,scene.time.now+6500);
 toast(scene.brachiosaurHerd.drinking?'🦕 Mira, la manada está bebiendo.':'🦕 '+petName+' se queda mirando a la manada.');
}
function stopLakeHerdWatch(scene=sceneRef){if(scene)scene.lakeHerdWatch=null;}
function updateLakeHerdWatch(scene,time,move){
 const watch=scene.lakeHerdWatch;if(!watch)return false;
 const elapsed=time-watch.at;
 if(move||!canWatchLakeHerd(scene)||elapsed>=5000){
  stopLakeHerdWatch(scene);scene.nextLakeHerdWatch=time+(move?650:1500);return false;
 }
 const guide=scene.brachiosaurHerd.members[0].sprite;
 if(Math.abs(player.x-guide.x)>6)player.setFlipX(player.x>guide.x);
 if(elapsed>=2200&&!watch.recorded){
  watch.recorded=true;
  if(!careMemory.albumHerd){
   careMemory={...careMemory,albumHerd:careCalendarDay(),albumHerdLook:!scene.brachiosaurHerd.drinking};
   renderDinoAlbum();saveProgress();
  }
 }
 return elapsed<950?'dino-look-up':'dino-idle';
}

const PTERO_PERCH_X=VOLCANO_LOOKOUT_X-50,PTERO_SECRET_X=10153;
const PTERO_WAYPOINTS=[10726,10541,10352,10193];
function pteroWeatherBlock(w){
 if(!w)return 'Clima del valle sin confirmar';
 if(dinoRainNow(w))return 'Espera a que pare la lluvia';
 if([71,73,75,77,85,86,95,96,99].includes(Number(w.weather_code)))return 'Espera a que se calme el tiempo';
 if((w.wind_speed_10m??0)>=55)return 'Espera a que baje el viento';
 return '';
}
function mountPteroTrail(scene){
 const paint=(name,w,h,draw)=>{const t=scene.textures.createCanvas(name,w,h);draw(t.getContext());t.refresh();};
 const poly=(c,p,color)=>{c.fillStyle=color;c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.fill();};
 const oval=(c,x,y,w,h,color)=>{c.fillStyle=color;c.beginPath();c.ellipse(x,y,w,h,0,0,Math.PI*2);c.fill();};
 const line=(c,p,col,w)=>{c.strokeStyle=col;c.lineWidth=w;c.lineCap='round';c.lineJoin='round';c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.stroke();};
 paint('dm-ptero-perched',124,70,c=>{
  poly(c,[[19,52],[35,43],[46,38],[69,31],[81,33],[94,48],[78,57],[63,53],[51,51],[42,56]],'#4e4b58');
  poly(c,[[49,44],[63,38],[74,42],[84,53],[68,51],[41,56]],'#ad8f79');
  poly(c,[[74,37],[81,24],[75,13],[89,22],[96,28],[118,35],[96,36],[92,44],[84,48]],'#625867');
  poly(c,[[85,33],[96,31],[116,35],[94,36],[88,40]],'#c5ad8f');oval(c,92,29,2.4,1.9,'#f3d9a8');
  line(c,[[70,51],[67,61],[60,63]],'#554751',2.4);line(c,[[78,51],[78,60],[84,63]],'#554751',2.4);
 });
 paint('dm-ptero-cove',448,300,c=>{
  const rock=c.createLinearGradient(0,20,0,283);rock.addColorStop(0,'#a77a78');rock.addColorStop(.4,'#7e626b');rock.addColorStop(1,'#615862');
  poly(c,[[0,298],[23,229],[39,155],[67,74],[127,31],[177,18],[247,35],[313,28],[372,67],[411,146],[429,232],[448,298]],rock);
  poly(c,[[91,282],[95,216],[129,156],[168,118],[204,104],[252,118],[283,135],[319,195],[319,288]],'#4a645f');
  poly(c,[[132,288],[146,230],[169,192],[209,170],[244,177],[278,201],[289,275]],'#49756b');
  poly(c,[[44,279],[54,185],[82,147],[108,132],[134,132],[123,152],[103,197],[91,229],[91,287]],'#897076');
  poly(c,[[324,289],[312,232],[307,192],[282,141],[270,121],[292,127],[322,152],[342,182],[354,230],[369,299]],'#aa8882');
  for(let i=0;i<36;i++){const x=18+(i*83)%409,y=52+(i*47)%224,k=9+(i*23)%32;
   line(c,[[x,y],[x+k*.47,y-4],[x+k,y-7]],i%4?'#d8aaa044':'#463d5066',1.8);
  }
  for(const [x,y,a,b] of [[48,174,42,38],[83,127,45,46],[121,101,44,32],[353,122,56,38],[387,172,46,46],[67,235,42,29],[363,234,50,36]]){
   const g=c.createRadialGradient(x-a*.25,y-b*.4,2,x,y,a);g.addColorStop(0,'#9cc88a');g.addColorStop(.55,'#548a70');g.addColorStop(1,'#3b5f5f');
   oval(c,x,y,a,b,g);
  }
  // Narrow cascade behind the already-walkable trail.
  line(c,[[204,171],[211,199],[211,229],[221,258],[214,276]],'#8ac2b6',18);
  line(c,[[208,166],[207,198],[218,231],[219,255],[215,278]],'#c4e6d5aa',4);
  line(c,[[212,183],[218,219],[212,235],[217,253]],'#57938b',3);
  oval(c,222,279,88,18,'#3c6c6d');oval(c,224,275,68,12,'#72bfb2');
  oval(c,228,274,44,7,'#a6d9c6a9');
  for(let i=0;i<15;i++){
   const x=28+(i*73)%380,y=267+(i*23)%22;
   oval(c,x,y,10,5,'#4e7a6a');oval(c,x+3,y-3,3,2,i%3?'#dac98c':'#d99d8d');
  }
 });
 const perch=scene.add.graphics({x:PTERO_PERCH_X,y:GROUND_Y-5}).setDepth(1.47).setName('guide-pterosaur-perch');
 perch.fillStyle(0x514b55,1);perch.fillPoints([{x:-35,y:6},{x:-32,y:-13},{x:-19,y:-25},{x:13,y:-25},{x:30,y:-11},{x:33,y:6}],true);
 perch.fillStyle(0x9e8580,1);perch.fillPoints([{x:-28,y:-13},{x:-18,y:-25},{x:13,y:-25},{x:27,y:-15},{x:10,y:-9}],true);
 const ring=scene.add.ellipse(PTERO_PERCH_X,GROUND_Y-51,72,48,0xffd691,.13).setDepth(1.5).setName('guide-pterosaur-hint');
 const bird=scene.add.image(PTERO_PERCH_X,GROUND_Y-55,'dm-ptero-perched').setScale(.95).setDepth(4.62).setName('guide-pterosaur').setFlipX(true);
 const cove=scene.add.image(PTERO_SECRET_X,GROUND_Y+10,'dm-ptero-cove').setOrigin(.5,1).setDepth(.83).setVisible(false).setAlpha(0).setName('pterosaur-secret-cove');
 const water=scene.add.graphics().setDepth(1.28).setName('pterosaur-cove-ripples');
 const trail=scene.add.graphics().setDepth(1.24).setName('pterosaur-secret-trail');
 scene.pteroTrail={perch,ring,bird,cove,water,trail,run:null,reveal:0};
 for(const o of [perch,ring,bird,water,trail])o.setVisible(false);
 bird.setInteractive({useHandCursor:true});
 bird.on('pointerdown',(_ptr,_x,_y,event)=>event?.stopPropagation?.());
 bird.on('pointerup',(_ptr,_x,_y,event)=>{event?.stopPropagation?.();startPteroTrail(scene);});
}
function pteroNearLookout(x){return Math.abs(x-PTERO_PERCH_X)<=135;}
function canStartPteroTrail(scene){
 return !!(scene?.pteroTrail&&!scene.pteroTrail.run&&player?.active&&player.body?.blocked.down&&
  !homeInside&&!plotReturn&&!isSleeping&&!petLife.sick&&!scene.scooter&&scene.mapRoute==null&&
  !scene.neighborGame&&!scene.hillRace&&!scene.bedWalk&&pteroNearLookout(player.x)&&!pteroWeatherBlock(localWeather));
}
function startPteroTrail(scene=sceneRef){
 if(!canStartPteroTrail(scene))return false;
 scene.pteroTrail.run={x:PTERO_PERCH_X,y:GROUND_Y-55,index:0,revealed:false};
 touchDirection=0;resetEdgeSteering();notePetInteraction();
 toast('🪽 El pterosaurio vuela hacia la izquierda. Síguelo a pie; te esperará.');
 return true;
}
function stopPteroTrail(scene=sceneRef,line=''){
 if(!scene?.pteroTrail?.run)return;
 scene.pteroTrail.run=null;
 if(line)toast(line);
}
function advancePteroGuide(run,x,delta){
 const pace=x<run.x-70?.258:.153,maxStep=Math.min(48,Math.max(0,delta))*pace,target=PTERO_WAYPOINTS[run.index];
 if(run.revealed||!Number.isFinite(target))return;
 const stayClose=run.x<x-153;
 if(!stayClose&&run.x>target)run.x=Math.max(target,run.x-maxStep);
 if(run.x<=target+.01&&x<=target+102){
  if(run.index===PTERO_WAYPOINTS.length-1)run.revealed=true;
  else run.index++;
 }
}
function updatePteroTrail(scene,time,delta){
 const s=scene.pteroTrail;if(!s||!player?.active)return;
 const x=player.x,open=!homeInside&&!plotReturn;
 const weather=pteroWeatherBlock(localWeather);
 if(s.run&&(!open||scene.scooter||scene.mapRoute!=null||isSleeping||x>VOLCANO_LOOKOUT_X+290||x<PTERO_SECRET_X-220))stopPteroTrail(scene);
 if(s.run&&weather)stopPteroTrail(scene,'🪽 El pterosaurio se ha resguardado. Vuelve al mirador cuando se calme el tiempo.');
 const run=s.run,quiet=reduceWindMotion(scene);
 const nearPerch=open&&Math.abs(x-PTERO_PERCH_X)<630;
 s.perch.setVisible(nearPerch);
 const ready=!run&&nearPerch&&!weather;
 const usable=ready&&canStartPteroTrail(scene);
 s.ring.setVisible(usable).setAlpha(quiet?.68:.47+(Math.sin(time/274)+1)*.21);
 s.bird.setVisible(!!run||ready);
 if(s.bird.input)s.bird.input.enabled=usable;
 if(run){
  const revealed=run.revealed;
  advancePteroGuide(run,x,delta);
  const perch=run.revealed,low=run.x<x-150;
  const targetY=perch?GROUND_Y-48:low?GROUND_Y-111:GROUND_Y-138;
  run.y+=(targetY-run.y)*Math.min(.2,Math.max(0,delta)/153);
  const flap=quiet?2:Math.floor(time/108)%6;
  setPteroArt(scene,s.bird,flap,perch);
  s.bird.setPosition(run.x,run.y);
  if(!revealed&&run.revealed)toast('🌿 Ahí está el paso oculto. Acércate a la poza.');
 }else if(ready){
  setPteroArt(scene,s.bird,2,true);
  s.bird.setPosition(PTERO_PERCH_X,GROUND_Y-55);
 }
 const discovered=!!(s.run?.revealed||careMemory.albumPteroTrail);
 const visible=open&&discovered&&Math.abs(x-PTERO_SECRET_X)<700;
 s.reveal+=((visible?1:0)-s.reveal)*Math.min(.25,Math.max(0,delta)/180);
 s.cove.setVisible(open&&s.reveal>.025).setAlpha(s.reveal);
 s.trail.setVisible(s.cove.visible);s.water.setVisible(s.cove.visible);
 if(s.cove.visible&&time>=(s.nextPaint??0)){
  s.nextPaint=time+66;s.water.clear();s.trail.clear();
  s.water.setAlpha(s.reveal);s.trail.setAlpha(s.reveal);
  for(let i=0;i<4;i++){const k=quiet?.38:(time/830+i*.25)%1;s.water.lineStyle(1.2,0xd3f6db,(1-k)*.6);s.water.strokeEllipse(PTERO_SECRET_X+13,GROUND_Y-10,15+k*61,2+k*8);}
  for(let i=0;i<9;i++){
   const px=PTERO_SECRET_X+168-i*21,py=GROUND_Y+7-Math.sin(i*.32)*18;
   s.trail.fillStyle(i%2?0xa2938c:0xc2ad91,.9);s.trail.fillEllipse(px,py,22-i*.7,6);
  }
 }
 if(run?.revealed&&Math.abs(x-PTERO_SECRET_X)<=115&&Math.abs(player.body.velocity.y)<190){
  if(!careMemory.albumPteroTrail){
   careMemory={...careMemory,albumPteroTrail:careCalendarDay()};renderDinoAlbum();saveProgress();
   scene.createPickupSpark(PTERO_SECRET_X,GROUND_Y-27,0xd3f0aa);
   toast('🌿 Encontrasteis la Poza Escondida. El recuerdo queda en el álbum.');
  }else toast('🌿 Habéis vuelto a la Poza Escondida.');
  stopPteroTrail(scene);
 }
}

const HOME_TREE_X=1825,HOME_TREE_DAY_MS=86400000;
function homeTreeStage(plantedAt,now=Date.now()){
 if(!Number.isSafeInteger(plantedAt)||plantedAt<=0)return 'soil';
 const days=Math.max(0,now-plantedAt)/HOME_TREE_DAY_MS;
 return days>=10?'mature':days>=3?'young':'sapling';
}
function mountHomeTree(scene){
 const sizes={soil:[66,20],sapling:[78,81],young:[132,150],mature:[220,225]};
 for(const [stage,[w,h]] of Object.entries(sizes)){
  const tex=scene.textures.createCanvas('dm-home-tree-'+stage,w,h),c=tex.getContext(),ground=h-8,cx=w/2;
  const ellipse=(x,y,rx,ry,col)=>{c.fillStyle=col;c.beginPath();c.ellipse(x,y,rx,ry,0,0,Math.PI*2);c.fill();};
  const line=(p,col,sw)=>{c.strokeStyle=col;c.lineCap='round';c.lineJoin='round';c.lineWidth=sw;c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.stroke();};
  const leaf=(x,y,angle,length,color)=>{
   c.save();c.translate(x,y);c.rotate(angle);
   c.fillStyle=color;c.beginPath();c.moveTo(0,0);c.quadraticCurveTo(length*.54,-length*.58,length,0);
   c.quadraticCurveTo(length*.43,length*.49,0,0);c.fill();
   c.strokeStyle='#e7e5a678';c.lineWidth=1;c.beginPath();c.moveTo(1,0);c.lineTo(length*.79,0);c.stroke();c.restore();
  };
  ellipse(cx,ground+3,stage==='soil'?30:w*.36,6,'#64583e30');
  if(stage==='soil'){
   ellipse(cx,ground+2,29,6,'#a58862');ellipse(cx-2,ground+2,19,3,'#81634b');
   for(let i=0;i<6;i++)ellipse(cx-17+i*7,ground+1+(i%2)*2,2,1.3,i%2?'#bfa37e':'#614f42');
   leaf(cx+7,ground-1,-.38,11,'#ccbd78');
  }else if(stage==='sapling'){
   line([[cx,ground],[cx-3,ground-23],[cx,ground-43],[cx+6,ground-57]],'#527b54',4);
   leaf(cx-2,ground-38,-2.36,26,'#78a362');
   leaf(cx,ground-48,-.58,28,'#a1b971');
   leaf(cx+4,ground-56,-1.34,18,'#bac985');
   leaf(cx-2,ground-24,-.26,16,'#719665');ellipse(cx,ground+1,19,3,'#82654b');
  }else{
   const mature=stage==='mature',top=ground-(mature?132:82),trunk=mature?23:12;
   const wood=c.createLinearGradient(cx-trunk,0,cx+trunk,0);
   wood.addColorStop(0,'#5d4947');wood.addColorStop(.52,'#a27c58');wood.addColorStop(1,'#674d47');
   line([[cx,ground],[cx-4,ground-h*.28],[cx+3,top],[cx-5,top-18]],wood,trunk);
   line([[cx-4,ground-h*.28],[cx-w*.21,top+18],[cx-w*.26,top-4]],wood,trunk*.54);
   line([[cx,ground-h*.36],[cx+w*.21,top+13],[cx+w*.26,top-11]],wood,trunk*.57);
   line([[cx-3,ground],[cx-16,ground+1],[cx-22,ground+3]],'#795b49',mature?5:3);
   line([[cx+5,ground],[cx+15,ground+1],[cx+24,ground+4]],'#86664d',mature?5:3);
   const branches=[[-.25,4,.23,.70],[-.12,-17,.26,.88],[.12,-23,.27,.87],[.26,3,.22,.73],[.02,4,.25,.83]];
   branches.forEach(([dx,dy,rr,k],i)=>{
    const x=cx+w*dx,y=top+dy*(mature?1.35:1),r=w*rr;
    const g=c.createRadialGradient(x-r*.39,y-r*.49,r*.12,x,y,r*1.11);
    g.addColorStop(0,i===2?'#c5cb7e':'#b1be78');g.addColorStop(.55,'#789d6b');g.addColorStop(1,'#4e7966');
    ellipse(x,y,r,r*k,g);
   });
   for(let i=0;i<(mature?19:12);i++){
    const x=cx+Math.sin(i*2.38)*(w*.12+(i%3)*w*.09),y=top-29+(i*19)%58;
    leaf(x,y,-1.7+(i%7)*.53,(mature?9:6)+i%4,i%4?'#cad1969b':'#ded29a96');
   }
  }
  tex.refresh();
 }
 const plant=scene.add.image(HOME_TREE_X,GROUND_Y,'dm-home-tree-soil').setOrigin(.5,.8).setDepth(1.63).setName('dino-home-tree').setVisible(false);
 const shadow=scene.add.ellipse(HOME_TREE_X+27,GROUND_Y-2,198,21,0x293d3b,.22).setDepth(1.31).setVisible(false).setName('dino-home-tree-shade');
 const glow=scene.add.ellipse(HOME_TREE_X,GROUND_Y+2,62,20,0xffd69a,.26).setDepth(1.57).setVisible(false).setName('dino-home-tree-seedbed');
 const hit=scene.add.zone(HOME_TREE_X,GROUND_Y-31,88,60).setDepth(4.44).setInteractive({useHandCursor:true});
 hit.input.enabled=false;
 hit.on('pointerdown',(_ptr,_x,_y,event)=>event?.stopPropagation?.());
 hit.on('pointerup',(_ptr,_x,_y,event)=>{event?.stopPropagation?.();useHomeTree(scene);});
 scene.homeTreeView={plant,shadow,glow,hit,stage:null};
}
function syncHomeTreeAction(stage){
 const b=$('#homeTreeAction');if(!b)return;
 const hidden=homeInside||!!plotReturn||!!(activeConnectedLand()??sceneRef?.parcelView?.land);if(b.hidden!==hidden)b.hidden=hidden;
 const label=stage==='soil'?'🌱 Plantar árbol':stage==='mature'?'🌳 Sombra del árbol':'🌿 Mi árbol';
 if(b.textContent!==label)b.textContent=label;
}
function updateHomeTree(scene,time){
 const t=scene.homeTreeView;if(!t||!player)return;
 const land=activeConnectedLand()??scene.parcelView?.land,stage=land?(land.tree??'soil'):homeTreeStage(careMemory.homeTreeAt);
 if(t.stage!==stage||t.connectedLand!==land){
  t.connectedLand=land;
  t.stage=stage;syncHomeTreeAction(stage);
  const texture='dm-home-tree-'+stage;t.plant.setTexture(texture);t.plant.setOrigin(.5,(t.plant.height-8)/t.plant.height);
 }
 if(scene.homeTreeButtonInside!==homeInside||scene.homeTreeButtonPlot!==plotReturn){
  scene.homeTreeButtonInside=homeInside;scene.homeTreeButtonPlot=plotReturn;syncHomeTreeAction(stage);
 }
 const allowed=!homeInside&&!plotReturn,near=allowed&&Math.abs(player.x-HOME_TREE_X)<780;
 t.plant.setVisible(near&&(!land||!!land.tree));t.shadow.setVisible(near&&stage==='mature'&&worldSceneLight?.isDay!==false);
 t.glow.setVisible(near&&!land&&stage==='soil'&&Math.abs(player.x-HOME_TREE_X)<245);
 if(t.glow.visible)t.glow.setAlpha(reduceWindMotion(scene)?.26:.20+(Math.sin(time/460)+1)*.075);
 if(t.hit.input)t.hit.input.enabled=near&&!land&&Math.abs(player.x-HOME_TREE_X)<=144;
}
function useHomeTree(scene=sceneRef){
 if(!scene?.homeTreeView||!player?.active||homeInside||plotReturn)return;
 if(Math.abs(player.x-HOME_TREE_X)>112){
  travelToDinoSpot({key:'home-tree',x:HOME_TREE_X,reach:35},'el jardín del refugio');
  return;
 }
 notePetInteraction();const now=Date.now(),stage=homeTreeStage(careMemory.homeTreeAt,now);
 if(stage==='soil'){
  careMemory={...careMemory,homeTreeAt:now};
  scene.createPickupSpark(HOME_TREE_X,GROUND_Y-25,0xe5cc90);
  showPetThought('🌱');toast('🌱 Habéis plantado vuestro árbol. Crece con los días, aunque cierres el juego.');
  renderDinoAlbum();renderTreeMission();updateHomeTree(scene,scene.time.now);saveProgress();
 }else if(stage==='mature'){
  if(scene.scooter){toast('🌳 Baja del patinete para descansar a la sombra.');return;}
  if(isSleeping)return;
  beginCareBeat(620);
  specialAnim='dino-seated';specialAnimUntil=now+2250;
  showPetThought('💚');toast('🌳 Dino se sienta contigo bajo vuestro árbol.');
 }else{
  showPetThought('🌿');
  const ageDays=Math.floor(Math.max(0,now-careMemory.homeTreeAt)/HOME_TREE_DAY_MS),days=(stage==='sapling'?3:10)-ageDays;
  toast((stage==='sapling'?'🌱 El brote sigue creciendo.':'🌿 Vuestro árbol ya tiene ramas.')+' Próxima etapa en '+days+(days===1?' día.':' días.'));
 }
}

const MUD_TRACK_X=[6455,6625,6810],MUD_BERRIES_X=6990,MUD_TRACK_WINDOW_MS=45*60000;
function freshMudTracks(snapshot,now){
 if(!snapshot||!Number.isFinite(now)||!Number.isFinite(snapshot.effectiveAt))return false;
 const {sample}=sharedWeatherAt(snapshot,now),elapsed=now-snapshot.effectiveAt;
 return !!sample&&!dinoRainNow(sample)&&dinoRainNow(snapshot.previous)&&elapsed>=0&&elapsed<MUD_TRACK_WINDOW_MS;
}
function mudTrailBlock(w){
 if(!w)return 'Clima del valle sin confirmar';
 if(dinoRainNow(w))return 'Espera a que pare la lluvia';
 if(!freshMudTracks(sharedWeather,worldWeatherClock()))return 'Busca huellas tras la próxima lluvia';
 return '';
}
function mountMudTrail(scene){
 const brush=(name,w,h,draw)=>{const tex=scene.textures.createCanvas(name,w,h);draw(tex.getContext());tex.refresh();};
 brush('dm-mud-tracks',113,58,c=>{
  const oval=(x,y,a,b,color,rotate=0)=>{c.fillStyle=color;c.beginPath();c.ellipse(x,y,a,b,rotate,0,Math.PI*2);c.fill();};
  oval(55,30,51,17,'#80665366',-.19);oval(56,28,44,12,'#8e745fae',-.19);
  for(const [x,y,a] of [[37,36,-.17],[76,23,-.27]]){
   c.save();c.translate(x,y);c.rotate(a);
   oval(0,0,9,6,'#b7a087b0',.18);oval(-1,-1,8,5,'#5f4b43',.18);
   oval(7,-7,7,2.4,'#604d45',-.5);oval(10,-2,8,2.65,'#604d45',-.1);oval(7,4,6,2.4,'#604d45',.29);
   oval(2,2,4.7,1.3,'#9b7a64',.08);
   c.restore();
  }
  for(let i=0;i<9;i++)oval(12+(i*19)%86,22+(i*13)%16,1.7+(i%3)*.65,.85,i%3?'#ae9479b0':'#705b52a7');
 });
 brush('dm-mud-wild-berries',100,89,c=>{
  const path=(p,c0)=>{c.fillStyle=c0;c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.fill();};
  const berry=(x,y,r)=>{const g=c.createRadialGradient(x-r*.35,y-r*.35,1,x,y,r);g.addColorStop(0,'#e98691');g.addColorStop(.55,'#ac516d');g.addColorStop(1,'#763f62');
   c.fillStyle=g;c.beginPath();c.arc(x,y,r,0,Math.PI*2);c.fill();};
  c.fillStyle='#584f56aa';c.beginPath();c.ellipse(49,77,40,9,0,0,Math.PI*2);c.fill();
  path([[16,77],[21,56],[36,61],[42,32],[56,47],[71,33],[75,59],[88,62],[80,78]],'#476e63');
  path([[23,70],[45,65],[42,43],[54,55],[69,43],[69,61],[81,63],[76,72]],'#87a475');
  for(const [x,y,r] of [[42,57,7],[59,56,8],[66,67,7],[50,68,7],[32,65,6]])berry(x,y,r);
  c.fillStyle='#ecd2ab';c.beginPath();c.ellipse(58,52,2.2,1.4,-.3,0,Math.PI*2);c.fill();
 });
 const makeSpot=(x,key,i)=>{
  const isBerry=key==='dm-mud-wild-berries',y=GROUND_Y+(isBerry?1:9);
  const object=scene.add.image(x,y,key).setOrigin(.5,isBerry?.86:.5).setDepth(isBerry?2.16:1.04).setName(isBerry?'mud-trail-berries':'mud-trail-track-'+i).setVisible(false);
  const hint=scene.add.ellipse(x,GROUND_Y+3,isBerry?87:78,22,0xffd69a,.10).setDepth(1.05).setVisible(false);
  const hit=scene.add.zone(x,GROUND_Y-5,130,86).setDepth(4.41).setInteractive({useHandCursor:true});
  hit.input.enabled=false;
  hit.on('pointerdown',(_ptr,_x,_y,event)=>event?.stopPropagation?.());
  hit.on('pointerup',(_ptr,_x,_y,event)=>{event?.stopPropagation?.();inspectMudTrack(scene,i);});
  return {x,object,hint,hit};
 };
 const spots=MUD_TRACK_X.map((x,i)=>makeSpot(x,'dm-mud-tracks',i));
 const berries=makeSpot(MUD_BERRIES_X,'dm-mud-wild-berries',spots.length);
 scene.mudTrail={spots,berries,step:null};
}
function nearMudTrailStart(x){return Math.abs(x-MUD_TRACK_X[0])<132;}
function canStartMudTrail(scene){
 return !!(scene?.mudTrail&&scene.mudTrail.step===null&&player?.active&&player.body?.blocked.down&&
  !homeInside&&!plotReturn&&!isSleeping&&!petLife.sick&&!scene.scooter&&scene.mapRoute==null&&
  !scene.neighborGame&&!scene.hillRace&&!scene.bedWalk&&nearMudTrailStart(player.x)&&!mudTrailBlock(localWeather));
}
function startMudTrail(scene=sceneRef){
 if(!canStartMudTrail(scene))return false;
 scene.mudTrail.step=0;notePetInteraction();
 toast('🐾 Toca la primera huella y sigue el rastro hacia la derecha.');
 return true;
}
function stopMudTrail(scene=sceneRef,line=''){
 if(!scene?.mudTrail||scene.mudTrail.step===null)return;
 scene.mudTrail.step=null;if(line)toast(line);
}
function inspectMudTrack(scene,i){
 const s=scene?.mudTrail,point=i===s?.spots.length?s?.berries:s?.spots[i];
 if(!point||!player?.active||homeInside||plotReturn||isSleeping||scene.scooter||dinoRainNow(localWeather)||Math.abs(player.x-point.x)>132)return;
 if(s.step===null&&(i!==0||!startMudTrail(scene)))return;
 if(s.step!==i)return;
 notePetInteraction();touchDirection=0;resetEdgeSteering();
 if(i<s.spots.length){
  s.step++;showPetThought('🐾');
  if(i===s.spots.length-1)toast('🍓 Las huellas terminan en unas bayas silvestres. Acércate y tócalas.');
  else toast('🐾 Hay otra huella más adelante, a la derecha.');
  return;
 }
 if(!careMemory.albumMudTrail){
  careMemory={...careMemory,albumMudTrail:careCalendarDay()};
  meters.hunger=Math.min(100,meters.hunger+12);updateHud();renderDinoAlbum();saveProgress();
  scene.createPickupSpark(MUD_BERRIES_X,GROUND_Y-13,0xe89c9e);
  toast('🍓 Dino ha probado las bayas. El rastro queda en vuestro álbum.');
 }else toast('🐾 Habéis vuelto a encontrar el final del rastro.');
 stopMudTrail(scene);
}
function updateMudTrail(scene,time){
 const s=scene.mudTrail;if(!s||!player?.active)return;
 const x=player.x,open=!homeInside&&!plotReturn;
 if(s.step!==null&&(!open||scene.scooter||scene.mapRoute!=null||isSleeping||x<MUD_TRACK_X[0]-290||x>MUD_BERRIES_X+240))stopMudTrail(scene);
 if(s.step!==null&&dinoRainNow(localWeather))stopMudTrail(scene,'🌧️ La lluvia ha borrado el rastro.');
 const active=s.step!==null;
 const near=open&&x>MUD_TRACK_X[0]-770&&x<MUD_BERRIES_X+650;
 const ready=near&&(active||!mudTrailBlock(localWeather)),q=reduceWindMotion(scene);
 const usable=active||near&&canStartMudTrail(scene);
 const show=(spot,visible,select)=>{
  spot.object.setVisible(visible).setAlpha(select?1:.73);
  spot.hint.setVisible(visible&&select&&usable&&Math.abs(x-spot.x)<200).setAlpha(q?.22:.14+(Math.sin(time/246)+1)*.075);
  if(spot.hit.input)spot.hit.input.enabled=visible&&select&&usable&&!scene.scooter&&Math.abs(x-spot.x)<=132;
 };
 for(let i=0;i<s.spots.length;i++)show(s.spots[i],ready&&i<=(s.step??0),i===(s.step??0));
 const ending=ready&&s.step===s.spots.length;
 show(s.berries,ending,ending);
}

const GARDEN_IDLE_MS=90000,GARDEN_REST_COOLDOWN_MS=360000;
const GARDEN_SUN_X=2070,GARDEN_COVER_X=1937;
function gardenNookChoice(weather,isDay){
 if(!weather||[65,67,75,82,86,95,96,99].includes(Number(weather.weather_code))||(weather.wind_speed_10m??0)>=55)return null;
 return dinoRainNow(weather)?{x:GARDEN_COVER_X,mode:'rain'}:{x:GARDEN_SUN_X,mode:isDay===false?'night':'sun'};
}
function mountGardenNook(scene){
 const bake=(name,w,h,draw)=>{const t=scene.textures.createCanvas(name,w,h);draw(t.getContext());t.refresh();};
 const shape=(c,p,col)=>{c.fillStyle=col;c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.closePath();c.fill();};
 const oval=(c,x,y,w,h,col)=>{c.fillStyle=col;c.beginPath();c.ellipse(x,y,w,h,0,0,Math.PI*2);c.fill();};
 const stroke=(c,p,col,w)=>{c.strokeStyle=col;c.lineWidth=w;c.lineCap='round';c.beginPath();p.forEach(([x,y],i)=>i?c.lineTo(x,y):c.moveTo(x,y));c.stroke();};
 bake('dm-garden-sun-rock',174,76,c=>{
  oval(c,87,67,75,8,'#3b4a3f51');
  shape(c,[[13,64],[19,42],[45,22],[74,17],[99,21],[128,18],[151,31],[165,58],[145,67]],'#7c726a');
  shape(c,[[19,42],[45,22],[74,17],[99,21],[128,18],[151,31],[137,44],[105,51],[57,49]],'#b8a286');
  shape(c,[[17,49],[54,48],[66,67],[22,66]],'#8f7e71');
  stroke(c,[[44,29],[69,22],[93,26],[118,22],[138,28]],'#d5bc8a',3);
  stroke(c,[[96,39],[112,33],[128,35]],'#a48d65',1.8);
  for(const [x,y,a,b] of [[22,61,17,5],[42,62,11,5],[140,59,15,4],[153,64,11,4]])oval(c,x,y,a,b,'#677f5e');
 });
 bake('dm-garden-cover',186,140,c=>{
  const g=c.createLinearGradient(0,40,0,140);g.addColorStop(0,'#797171');g.addColorStop(1,'#4e625d');
  shape(c,[[8,137],[18,107],[22,77],[46,44],[83,31],[134,32],[161,51],[174,84],[181,137]],g);
  shape(c,[[43,137],[48,108],[66,81],[83,75],[114,75],[136,91],[143,137]],'#475753');
  shape(c,[[13,87],[22,71],[44,54],[66,53],[51,72],[33,84]],'#9a8777');
  shape(c,[[145,64],[157,62],[171,88],[176,116],[161,104]],'#9b897c');
  for(const [x,y,w,h] of [[39,44,37,22],[73,31,43,23],[104,26,52,22],[143,38,38,24],[160,56,22,17]]){
   const leaf=c.createRadialGradient(x-w*.23,y-h*.38,1,x,y,w);leaf.addColorStop(0,'#b4c183');leaf.addColorStop(.52,'#7c9d74');leaf.addColorStop(1,'#4d7466');
   oval(c,x,y,w,h,leaf);
  }
  for(let i=0;i<13;i++)oval(c,22+(i*19)%139,40+(i*11)%26,2,1.35,i%3?'#d8dc9d':'#b7c780');
  stroke(c,[[53,123],[64,104],[74,99]],'#9a8775',2);
  oval(c,96,134,48,5,'#243b3b64');
 });
 const sun=scene.add.image(GARDEN_SUN_X,GROUND_Y+3,'dm-garden-sun-rock').setOrigin(.5,.91).setDepth(1.48).setName('dino-sun-rock').setVisible(false);
 const cover=scene.add.image(GARDEN_COVER_X,GROUND_Y+3,'dm-garden-cover').setOrigin(.5,.979).setDepth(1.42).setName('dino-rain-nook').setVisible(false);
 const seat=scene.add.ellipse(GARDEN_SUN_X+46,GROUND_Y-5,53,16,0xffdb9c,.27).setDepth(1.52).setName('dino-garden-seat').setVisible(false);
 const hit=scene.add.zone(GARDEN_SUN_X+46,GROUND_Y-23,74,46).setDepth(4.62).setInteractive({useHandCursor:true});
 hit.input.enabled=false;
 hit.on('pointerdown',(_ptr,_x,_y,event)=>{event?.stopPropagation?.();joinGardenNook(scene);});
 scene.gardenNook={sun,cover,seat,hit,run:null,lastStart:-Infinity,usedTouch:null};
}
function syncGardenNookButton(){
 const b=$('#gardenNookAction');if(!b)return;
 const hide=homeInside||!!plotReturn;if(b.hidden!==hide)b.hidden=hide;
}
function gardenNookEligibility(scene){
 return !!(scene?.gardenNook&&player?.active&&player.body?.blocked.down&&
  !homeInside&&!plotReturn&&!scene.scooter&&!isSleeping&&!petLife.sick&&!petBored&&
  !scene.neighborGame&&!scene.hillRace&&!scene.bedWalk&&!scene.rainTogether&&!scene.pteroTrail?.run&&scene.mudTrail?.step==null&&
  meters.hunger>=30&&meters.thirst>=32&&meters.clean>=30&&meters.energy>=28&&meters.happiness>=42);
}
function startGardenNook(scene,choice,time,now=performance.now()){
 const g=scene.gardenNook;
 g.lastStart=now;g.usedTouch=petLastInteractionAt;
 g.run={...choice,phase:'walk',touch:petLastInteractionAt,expires:time+8500,joined:false};
 scene.greetingUntil=0;scene.greetingPending=false;scene.petComfortAt=null;
}
function stopGardenNook(scene=sceneRef){
 const g=scene?.gardenNook;if(!g?.run)return;
 g.run=null;g.seat.setVisible(false);if(g.hit.input)g.hit.input.enabled=false;
}
function useGardenNook(scene=sceneRef){
 if(!scene?.gardenNook||!player?.active||homeInside||plotReturn)return;
 const g=scene.gardenNook,choice=gardenNookChoice(localWeather,worldSceneLight?.isDay);
 if(!choice){toast('🌿 El rincón no está a resguardo con este tiempo.');return;}
 if(scene.scooter){toast('🌿 Baja del patinete para descansar.');return;}
 if(g.run?.phase==='rest'){joinGardenNook(scene);return;}
 if(!gardenNookEligibility(scene)){toast('🌿 Dino necesita estar tranquilo para descansar.');return;}
 if(Math.abs(player.x-choice.x)>315){
  travelToDinoSpot({key:'garden-nook',x:choice.x,reach:35},'el rincón de Dino');return;
 }
 notePetInteraction();startGardenNook(scene,choice,scene.time.now);
}
function joinGardenNook(scene=sceneRef){
 const garden=scene?.gardenNook,run=garden?.run;if(run?.phase!=='rest'||run.joined||!player?.active||
  Math.abs(player.x-run.x)>37||homeInside||plotReturn)return;
 notePetInteraction();run.touch=petLastInteractionAt;run.joined=true;run.joinedAt=performance.now();
 garden.seat.setVisible(false);if(garden.hit.input)garden.hit.input.enabled=false;
 run.expires=Math.max(run.expires,scene.time.now+2300);
 showPetThought('💚');
 if(!careMemory.albumGardenNook){
  careMemory={...careMemory,albumGardenNook:careCalendarDay()};renderDinoAlbum();saveProgress();
 }
 toast('💚 Dino se hace a un lado para dejarte sitio.');
}
function gardenNookMotion(scene,time,now,blocked){
 const g=scene.gardenNook;if(!g||!player?.active)return {direction:0,pose:null};
 const outside=!homeInside&&!plotReturn,x=player.x,near=outside&&Math.abs(x-GARDEN_SUN_X)<825;
 g.sun.setVisible(near);g.cover.setVisible(near);syncGardenNookButton();
 const choice=gardenNookChoice(localWeather,worldSceneLight?.isDay);
 let r=g.run;
 if(r&&r.touch!==petLastInteractionAt&&r.joined&&now-r.joinedAt<260)r.touch=petLastInteractionAt;
 if(r&&(blocked||!outside||scene.scooter||scene.mapRoute!=null||isSleeping||petLife.sick||!choice||choice.mode!==r.mode||r.touch!==petLastInteractionAt||time>=r.expires)){
  stopGardenNook(scene);r=null;
 }
 if(!r&&!blocked&&choice&&gardenNookEligibility(scene)&&(lastThermalStatus==='comfortable'||lastThermalStatus==='cold'&&choice.mode!=='night')&&
  petLastInteractionAt!=null&&now-petLastInteractionAt>=GARDEN_IDLE_MS&&g.usedTouch!==petLastInteractionAt&&now-g.lastStart>=GARDEN_REST_COOLDOWN_MS&&
  scene.mapRoute==null&&Math.abs(player.body.velocity.x)<12&&Math.abs(choice.x-x)<=255){
  startGardenNook(scene,choice,time,now);r=g.run;
 }
 if(!r)return {direction:0,pose:null};
 if(r.phase==='walk'){
  if(Math.abs(r.x-x)>15)return {direction:Math.sign(r.x-x),pose:null};
  player.setVelocityX(0);player.setAccelerationX(0);
  r.phase='rest';r.expires=time+9300;
  showPetThought(r.mode==='rain'?'🌧️':r.mode==='night'?'🌙':'☀️');
 }
 g.seat.setVisible(!r.joined).setX(r.x+43).setAlpha(reduceWindMotion(scene)?.3:.20+(Math.sin(time/292)+1)*.09);
 g.hit.setX(r.x+43);if(g.hit.input)g.hit.input.enabled=!r.joined;
 return {direction:0,pose:'dino-seated'};
}

function nearbyInteractionTarget(scene){
 if(!player?.active||homeInside||plotReturn||isSleeping||hiddenAt||hasDinoDetailPanel()||
  ['#socialHub','#shelterHub','#plazaChatOverlay','#privateChatOverlay'].some(id=>$(id)?.hidden===false))return null;
 const x=player.x,tree=scene.homeTreeView,garden=scene.gardenNook,bird=scene.pteroTrail?.bird,trail=scene.mudTrail;
 if(tree?.stage&&tree.hit?.input?.enabled&&Math.abs(x-HOME_TREE_X)<=112){
  const key=tree.stage==='soil'&&!careMemory.homeTreeAt?'plant':tree.stage==='mature'?'shade':'tree';
  return {key,x:HOME_TREE_X,y:GROUND_Y-(key==='shade'?148:129)};
 }
 if(garden?.run?.phase==='rest'&&!garden.run.joined&&garden.hit?.input?.enabled)
  return {key:'seat',x:garden.hit.x,y:GROUND_Y-47};
 const stone=lakeStoneNearbyTarget(scene);
 // On the east bank choose the nearer activity, not whichever was added first.
 if(stone&&(stone.i===0||Math.abs(x-stone.x)<=Math.abs(x-LAKE_HERD_WATCH_X)))return stone;
 if(onSharedPlaza(x)&&Math.abs(x-SHARED_PLAZA_MID)<245&&!scene.bowlSip&&scene.dinoPlanMotion?.kind!=='fountain')
  return {key:'fountain',x:SHARED_PLAZA_MID,y:GROUND_Y-98};
 if(!scene.lakeHerdWatch&&scene.time.now>=(scene.nextLakeHerdWatch??0)&&Math.abs(player.body.velocity.x)<48&&canWatchLakeHerd(scene))
  return {key:'herd',x:LAKE_HERD_WATCH_X,y:GROUND_Y-127};
 if(stone)return stone;
 if(x>=2580&&x<=3080)return hillRaceNearbyTarget(scene);
 if(nearObsidian(x)&&!specialAnim&&Date.now()>=(scene.careBeatUntil??0)&&canDiscoverObsidian(scene))
  return {key:'obsidian',x:LAVA_OBSIDIAN_X,y:GROUND_Y-124};
 if(Math.abs(x-FOSSIL_DIG_X)<=112&&Math.abs(player.body.velocity.x)<48&&
  !specialAnim&&Date.now()>=(scene.careBeatUntil??0)&&canSearchFossils(scene))
  return {key:'fossils',x:FOSSIL_DIG_X,y:GROUND_Y-123};
 if(Math.abs(x-CAVE_MEMORY_X)<=114&&Math.abs(player.body.velocity.x)<48&&
  !specialAnim&&Date.now()>=(scene.careBeatUntil??0)&&canPlayCaveMemory(scene))
  return {key:'crystals',x:CAVE_MEMORY_X,y:GROUND_Y-125};
 if(bird?.visible&&bird.input?.enabled&&canStartPteroTrail(scene))
  return {key:'pterosaur',x:bird.x,y:bird.y-43};
 if(trail&&!scene.scooter&&!dinoRainNow(localWeather)){
  const i=trail.step??0,node=i===trail.spots.length?trail.berries:trail.spots[i];
  if(node?.object.visible&&node.hit.input?.enabled&&Math.abs(x-node.x)<=132&&(trail.step!=null||canStartMudTrail(scene)))
   return {key:'mud',i,x:node.x,y:GROUND_Y-(i===trail.spots.length?76:49)};
 }
 return x>=5850&&x<=8120?fireflyNearbyTarget(scene):null;
}
const DINO_TAP_LABELS=Object.freeze({
 plant:'Plantar el árbol',tree:'Acercarte a tu árbol',shade:'Descansar a la sombra del árbol',
 seat:'Sentarte con Dino',herd:'Observar la manada',stones:'Cruzar por las piedras',
 fountain:'Beber en la fuente',fossils:'Buscar fósiles',crystals:'Jugar con los cristales',
 pterosaur:'Seguir al pterosaurio',mud:'Examinar la huella',firefly:'Observar las luciérnagas',
 hillrace:'Correr con Luna',obsidian:'Recoger la obsidiana',
 road_park:'Descansar en el parque',road_memorial:'Recordar en el cementerio',
 road_butterfly:'Escondite de mariposas',road_gym:'Salto de troncos',road_water:'Abrir Parque del Agua',
 road_picnic:'Descansar en el merendero',road_return:'Volver al valle'
});
const DINO_WISH_GAP=15*60*1000;
const DINO_WISH_CARE_FIRST=['sick','recovery','thirst','hunger','tired','cold','hot'];
function dinoWishKind(needs){
 if(needs.some(key=>DINO_WISH_CARE_FIRST.includes(key)))return null;
 return needs.includes('crying')||needs.includes('sad')?'comfort':needs.includes('bored')?'ball':null;
}
function closeDinoWish(scene=sceneRef){
 const w=scene?.petWish,box=$('#dinoWish');
 if(w){scene.petWish=null;w.ball?.destroy();}
 if(box&&!box.hidden)box.hidden=true;
}
function paintDinoWish(w,line,label='',busy=false){
 const box=$('#dinoWish'),btn=$('#dinoWishAction');
 if(!box||!btn)return;
 $('#dinoWishName').textContent=petName;
 $('#dinoWishText').textContent=line;
 btn.hidden=!label;
 if(label&&btn.textContent!==label)btn.textContent=label;
 btn.setAttribute('aria-disabled',String(busy));
 box.hidden=false;
}
const DINO_WISH_PANELS=['#socialHub','#needsPanel','#dinoMissionsPanel','#festivalPanel','#homeDecorPanel','#shelterHub','#plotGuestPanel','#plazaChatOverlay','#privateChatOverlay','#dinoPlanPanel','#dinoDestinations','#fossilPanel','#caveMemoryPanel'];
function updateDinoWish(scene,time,move,activity,grounded,route,wet){
 const w=scene.petWish;
 const blocked=move||activity||!grounded||wet||route||hiddenAt||document.hidden||isSleeping||guestShelter||plotReturn||scene.parcelView||scene.scooter||scene.bedWalk||scene.neighborGame||neighborhood?.ball||liveGame||
  scene.litterVisit||scene.litterClean||scene.reunionActive||scene.gardenNook?.run||scene.lakeHerdWatch||scene.lakeStone||scene.fireflyWatch||scene.hillRace||roadChallenge||
  Math.abs(player.body.velocity.x)>15||DINO_WISH_PANELS.some(id=>$(id)?.hidden===false);
 if(blocked||(w&&(homeInside!==w.inside||Math.abs(player.x-w.x)>20))){if(w)closeDinoWish(scene);return;}
 if(!w&&(!petBored&&meters.happiness>=49||time<(scene.nextPetWishAt??0)||scene.dinoScoutActive||$('#dinoNeedAlert')?.hidden===false||$('#dinoPostcardShortcut')?.hidden===false||$('#bubble')?.hidden===false||specialAnim))return;
 const needs=getDinoNeeds();
 if(w){
  if(needs.some(key=>DINO_WISH_CARE_FIRST.includes(key))||
    w.phase==='offer'&&(w.kind==='ball'&&(needs.includes('sad')||needs.includes('crying')||!petBored)||w.kind==='comfort'&&!needs.some(k=>k==='sad'||k==='crying'))){closeDinoWish(scene);return;}
  if(w.phase==='rolling'){
   const t=Math.min(1,(time-w.at)/920),edge=Math.sin(Math.PI*t);
   w.ball.setPosition(w.ballX+w.dir*edge*52,w.ballY-Math.sin(Math.PI*(t%0.5)*2)*3).setAngle(w.dir*edge*245);
   if(t>=1){
    playDinoSound('ballTap','trail',.6);
    if(w.count<3){w.phase='waiting';paintDinoWish(w,'¡Aquí va de vuelta!','⚽ Rodar otra vez · '+w.count+'/3');}
    else{
     w.phase='done';w.ball.destroy();w.ball=null;
     meters.happiness=Math.min(100,meters.happiness+18);meters.energy=Math.max(0,meters.energy-3);
     rememberPetCare('ball');lastActivity='play';refreshMood();updateHud();saveProgress();
     specialAnim='dino-happy';specialAnimUntil=Date.now()+1050;showPetThought('💚');
     paintDinoWish(w,'¡Me ha encantado jugar contigo!');
    }
   }
  }
  return;
 }
 const kind=dinoWishKind(needs);if(!kind)return;
 const camera=scene.cameras.main.worldView,dir=player.x<(camera.left+camera.right)/2?1:-1;
 const ballX=player.x+dir*27,ballY=homeInside?player.y+20:player.body.bottom+dinoForegroundY()-10;
 const wish={kind,x:player.x,inside:homeInside,ballX,ballY,dir,phase:'offer',count:0};
 if(kind==='ball')wish.ball=createVisibleBall(ballX,ballY).setDisplaySize(24,24).setDepth(DINO_FRONT_DEPTH+.21).setName('dino-wish-ball');
 scene.petWish=wish;scene.nextPetWishAt=time+DINO_WISH_GAP;
 if(kind==='ball')paintDinoWish(wish,'He traído mi pelota. ¿Me la ruedas?','⚽ Rodar la pelota');
 else paintDinoWish(wish,'¿Me haces un mimo? Me vendría bien tu compañía.','💚 Acariciar');
}
function acceptDinoWish(){
 const scene=sceneRef,w=scene?.petWish;
 if(!w||!['offer','waiting'].includes(w.phase)||hiddenAt||document.hidden||isSleeping||actionLock||touchDirection||Math.abs(player?.body?.velocity?.x??0)>15)return;
 if(getDinoNeeds().some(key=>DINO_WISH_CARE_FIRST.includes(key))){closeDinoWish(scene);return;}
 if(w.kind==='comfort'){
  performAction('pet');scene.petWish=w;w.phase='done';
  paintDinoWish(w,'Gracias por quedarte conmigo. 💚');return;
 }
 notePetInteraction();w.phase='rolling';w.at=scene.time.now;w.count++;
 playDinoSound('ballTap','trail',.74);paintDinoWish(w,'¡Voy!','⚽ Rodando… '+w.count+'/3',true);
}

const DINO_SCOUT_CLUES=Object.freeze({
 herd:{line:'Mira la manada. Creo que se acerca a beber.',memory:'albumHerd'},
 stones:{line:'Esas piedras planas podrían saltar sobre el agua.',memory:'albumLakeStone'},
 fossils:{line:'Esa piedra tiene una forma rara. ¿La cepillamos?',memory:'albumFossils'},
 crystals:{line:'¡Los cristales se encienden en orden! Fíjate.',memory:'albumCrystal'},
 obsidian:{line:'Esa piedra negra brilla junto al puente.',memory:'albumObsidian'},
 pterosaur:{line:'Ese pterosaurio parece esperar que lo sigamos.',memory:'albumPteroTrail'},
 mud:{line:'Esas huellas parecen frescas. ¿Adónde irán?',memory:'albumMudTrail'},
 firefly:{line:'Veo lucecitas entre los árboles. Vamos despacio.',memory:'albumFirefly'},
 road_butterfly:{line:'¡Una mariposa se esconde entre las flores!',challenge:'butterfly'},
 road_water:{line:'La fuente está separada de la charca. ¿Unimos los canales?',challenge:'water'}
});
const DINO_SCOUT_MIN_PAUSE=420,DINO_SCOUT_GAP=16000,DINO_SCOUT_REPEAT=180000;
function dinoScoutClue(target,memory){
 if(!target||target.land||!Object.hasOwn(DINO_SCOUT_CLUES,target.key)||target.key==='mud'&&target.i!==0)return null;
 const clue=DINO_SCOUT_CLUES[target.key];
 if(clue.memory&&memory?.[clue.memory]||clue.challenge&&((memory?.roadDiscoveries??0)&roadDiscoveryBit(clue.challenge)))return null;
 return clue;
}
function dismissDinoScout(scene=sceneRef){
 const bubble=$('#dinoScoutClue');
 if(scene){scene.dinoScoutActive=null;scene.dinoScoutCandidate=null;}
 if(bubble&&!bubble.hidden)bubble.hidden=true;
}
function syncDinoScoutClue(scene,target,time,moving=false){
 const bubble=$('#dinoScoutClue');if(!bubble||scene!==sceneRef)return;
 const x=logicalRoadX(player?.x,scene),blocked=moving||Math.abs(player?.body?.velocity?.x??0)>19||
  !target||homeInside||isSleeping||hiddenAt||plotReturn||guestShelter||scene.parcelView||scene.mapRoute!=null||!!scene.scooter;
 const active=scene.dinoScoutActive;
 if(active){
  if(blocked||target.key!==active.key||Math.abs(x-active.x)>30||!dinoScoutClue(target,careMemory)){dismissDinoScout(scene);return;}
  return; // A hint stays readable indefinitely until Dino moves or the player closes/uses it.
 }
 if(blocked){scene.dinoScoutCandidate=null;return;}
 if(scene.petWish||time<(scene.dinoScoutNextAt??0)||$('#dinoNeedAlert')?.hidden===false||$('#bubble')?.hidden===false||
   $('#dinoPostcardShortcut')?.hidden===false||scene.bedWalk||scene.neighborGame||Date.now()<(scene.careBeatUntil??0))return;
 const clue=dinoScoutClue(target,careMemory);
 if(!clue)return;
 const seen=scene.dinoScoutSeen??=new Map();
 if(time-(seen.get(target.key)??-Infinity)<DINO_SCOUT_REPEAT)return;
 if(scene.dinoScoutCandidate?.key!==target.key){scene.dinoScoutCandidate={key:target.key,since:time};return;}
 if(time-scene.dinoScoutCandidate.since<DINO_SCOUT_MIN_PAUSE)return;
 scene.dinoScoutActive={key:target.key,x};scene.dinoScoutNextAt=time+DINO_SCOUT_GAP;seen.set(target.key,time);
 // If the actual interaction arrow is high in a shallow frame, keep it above the bubble.
 const arrowTop=parseFloat(scene.nearbyInteraction?.top??'90');
 bubble.dataset.below=String(Number.isFinite(arrowTop)&&arrowTop<31&&scene.scale.height>=160);
 $('#dinoScoutText').textContent=clue.line;
 bubble.hidden=false;
}

function worldTapTarget(scene){
 if(scene!==sceneRef||!player?.active||homeInside||plotReturn||isSleeping||hiddenAt||hasDinoDetailPanel()||
  ['#socialHub','#shelterHub','#plazaChatOverlay','#privateChatOverlay','#plotVisitConfirm','#needsPanel','#dinoMissionsPanel','#festivalPanel','#dinoPlanPanel'].some(id=>$(id)?.hidden===false))return null;
 const street=neighborhood;
 if(street){
  if(street.ball||street.opening)return null;
  const x=logicalRoadX();
  const spot=streetLandmarkNear(street,x);
  const land=connectedRoadLotAt(x);
  if(land&&!land.self&&(land.canEnter||land.canKnock)&&!liveMeetVisit&&Math.abs(x-land.x)<=115)
   return {key:'land_'+land.key,x:scene.parcelView?HOME_DOOR_X:land.x,y:GROUND_Y-132,land,street};
  return spot?{key:'road_'+spot.kind,x:roadX(street.side,spot.x),y:GROUND_Y-91,spot,street}:null;
 }
 return nearbyInteractionTarget(scene);
}
function activateWorldTap(scene,t){
 dismissDinoScout(scene);
 if(t.land){useStreetDoor(t.land,t.street);return;}
 if(t.spot){useStreetLandmark(t.spot);return;}
 if(t.key==='plant'||t.key==='tree'||t.key==='shade')useHomeTree(scene);
 else if(t.key==='seat')joinGardenNook(scene);
 else if(t.key==='herd')startLakeHerdWatch(scene);
 else if(t.key==='stones')startLakeStone(scene);
 else if(t.key==='fountain')performAction('drink');
 else if(t.key==='fossils')openFossils(scene);
 else if(t.key==='crystals')openCaveMemory(scene,true);
 else if(t.key==='pterosaur')startPteroTrail(scene);
 else if(t.key==='mud')inspectMudTrack(scene,t.i);
 else if(t.key==='firefly')startFireflyWatch(scene);
 else if(t.key==='hillrace')startHillRace(scene);
 else if(t.key==='obsidian')discoverObsidian(scene);
}
function mountNearbyInteractionHint(scene){
 const button=$('#dinoWorldTap');if(!button)return;
 button.hidden=true;button.onpointerdown=e=>e.stopPropagation();
 button.onpointerup=e=>e.stopPropagation();
 const click=e=>{
  e.stopPropagation();
  const shown=scene.nearbyInteraction?.target,t=worldTapTarget(scene);
  if(!shown||!t||t.key!==shown.key||t.i!==shown.i||t.street!==shown.street||t.spot!==shown.spot||t.x!==shown.x){updateNearbyInteractionHint(scene,scene.time.now);return;}
  activateWorldTap(scene,t);updateNearbyInteractionHint(scene,scene.time.now);
 };
 button.onclick=click;scene.nearbyInteraction={button,target:null,left:'',top:'',label:''};
 scene.events.once('shutdown',()=>{if(button.onclick===click){button.hidden=true;button.onclick=null;}});
}
function syncWorldTapButton(scene,hint,t){
 const button=hint.button,cam=scene.cameras.main,z=cam?.zoom||1;
 const width=scene.scale.width,height=scene.scale.height;
 // Phaser camera scroll uses an unzoomed viewport center; CSS percentages also survive device pixel ratio.
 const x=t&&cam?cam.x+cam.width*.5+(t.x-cam.scrollX-cam.width*.5)*z:NaN;
 const y=t&&cam?cam.y+cam.height*.5+(t.y-cam.scrollY-cam.height*.5)*z:NaN;
 const show=!!t&&width>=52&&height>=52&&Number.isFinite(x)&&Number.isFinite(y)&&x>=-20&&x<=width+20&&y<=height+24;
 if(button.hidden===show)button.hidden=!show;
 hint.target=show?t:null;if(!show)return;
 const left=(Math.max(26,Math.min(width-26,x))/width*100).toFixed(2)+'%';
 const top=(Math.max(26,Math.min(height-26,y))/height*100).toFixed(2)+'%';
 const label=t.land?(t.land.canEnter?'Entrar al refugio de ':'Tocar puerta de ')+t.land.name:DINO_TAP_LABELS[t.key]||'Interactuar';
 if(hint.left!==left){hint.left=left;button.style.left=left;}
 if(hint.top!==top){hint.top=top;button.style.top=top;}
 if(hint.label!==label){hint.label=label;button.setAttribute('aria-label',label);button.title=label;}
 const caption=button.querySelector('.dino-door-caption');
 if(caption){
  const challenge=t.spot?.kind==='gym'||t.spot?.kind==='butterfly'||t.spot?.kind==='water';
  const shown=t.land?(t.land.canEnter?'Entrar':'Tocar puerta'):challenge?(t.spot.kind==='gym'?'Jugar a los saltos':t.spot.kind==='water'?'Beber o jugar':'Jugar a las mariposas'):'';
  caption.hidden=!shown;if(caption.textContent!==shown)caption.textContent=shown;
 }
}
function updateNearbyInteractionHint(scene,time,moving=false){
 const hint=scene.nearbyInteraction;if(!hint)return;
 const t=worldTapTarget(scene);
 if(scene.fossilGround?.hit?.input)scene.fossilGround.hit.input.enabled=t?.key==='fossils';
 if(scene.lavaTrail?.tokenHit?.input)scene.lavaTrail.tokenHit.input.enabled=t?.key==='obsidian';
 if(scene.caveMemoryCrystals?.hit?.input)scene.caveMemoryCrystals.hit.input.enabled=t?.key==='crystals';
 scene.lakeStoneBanks?.forEach((bank,i)=>{if(bank.hit.input)bank.hit.input.enabled=t?.key==='stones'&&t.i===i;});
 if(scene.forestFireflyTap?.input){
  const canTap=t?.key==='firefly';scene.forestFireflyTap.input.enabled=canTap;
  if(canTap)scene.forestFireflyTap.setPosition(t.x,GROUND_Y-78);
 }
 syncWorldTapButton(scene,hint,t);
 syncDinoScoutClue(scene,hint.target,time,moving);
}

function mountDinoParallax(scene){
 [.16,.33,.56].forEach((speed,layer)=>{for(let i=0;i<=Math.ceil((WORLD_W*speed+1050)/700);i++){
  const p=Math.max(0,Math.min(WORLD_W,(i*700-500)/speed));
  const biome=p<2500?0:p<4500?1:p<8500?2:p<11800?3:4;
  addScenery(scene,scene.add.image(i*700-100,GROUND_Y-100+(layer===2?10:0),'dm-ridge-'+biome+'-'+layer).setScrollFactor(speed,1).setDepth(-8+layer),365);
 }});
}
function mountDinoTerrain(scene,a,b){
 const boundaries=[0,2500,4500,8500,11800,WORLD_W];
 for(let i=0;i<5;i++){
  const lo=Math.max(a,boundaries[i]),hi=Math.min(b,boundaries[i+1]);
  for(let x=lo;x<hi;x+=1500){
   const w=Math.min(hi-x,1500);
   addScenery(scene,scene.add.tileSprite(x+w/2,GROUND_Y+114,w,228,'dm-ground-'+i).setOrigin(.5).setDepth(.05),w/2);
   addScenery(scene,scene.add.tileSprite(x+w/2,DINO_TRAIL_CENTER_Y,w,76,'dm-trail-'+i).setOrigin(.5).setDepth(.62),w/2);
  }
 }
}
function makeWorldTextures(scene){
 const palettes=[['#286343','#3b8950','#70b65c'],['#315f47','#4c8a55','#91bd67'],['#255a42','#347a4b','#5fa65c']];
 palettes.forEach((p,i)=>{const tex=scene.textures.createCanvas('tree-'+i,160,220),ctx=tex.getContext();const trunk=ctx.createLinearGradient(64,90,100,215);trunk.addColorStop(0,'#a8794b');trunk.addColorStop(.5,'#795037');trunk.addColorStop(1,'#4e382b');ctx.fillStyle=trunk;ctx.beginPath();ctx.moveTo(69,215);ctx.quadraticCurveTo(73,165,68,124);ctx.lineTo(91,124);ctx.quadraticCurveTo(89,175,101,215);ctx.closePath();ctx.fill();ctx.strokeStyle='#c3935b';ctx.lineWidth=4;ctx.beginPath();ctx.moveTo(77,205);ctx.quadraticCurveTo(82,158,78,132);ctx.stroke();ctx.strokeStyle='#68432e';ctx.lineWidth=9;ctx.beginPath();ctx.moveTo(76,150);ctx.quadraticCurveTo(48,117,33,96);ctx.moveTo(87,144);ctx.quadraticCurveTo(112,114,127,91);ctx.stroke();
 const clusters=[[80,73,55,61],[42,91,39,45],[117,91,39,45],[58,48,38,43],[102,46,40,44],[80,105,47,44]];clusters.forEach(([x,y,rx,ry],k)=>{const g=ctx.createRadialGradient(x-rx*.25,y-ry*.35,2,x,y,Math.max(rx,ry));g.addColorStop(0,p[2]);g.addColorStop(.55,p[1]);g.addColorStop(1,p[0]);ctx.fillStyle=g;ctx.beginPath();ctx.ellipse(x,y,rx,ry,(k%3-.8)*.12,0,Math.PI*2);ctx.fill();});
 ctx.fillStyle='rgba(190,230,130,.65)';for(let n=0;n<28;n++){const x=28+(n*37)%105,y=35+(n*23)%100;ctx.beginPath();ctx.ellipse(x,y,3.2,5.2,(n%3)*.5,0,Math.PI*2);ctx.fill();}ctx.fillStyle='rgba(255,235,160,.8)';for(let n=0;n<5;n++){ctx.beginPath();ctx.arc(44+n*18,78+(n%2)*18,2,0,Math.PI*2);ctx.fill();}tex.refresh();});
 const bush=scene.textures.createCanvas('bush-texture',112,72),bc=bush.getContext(),bg=bc.createRadialGradient(48,15,2,55,37,48);bg.addColorStop(0,'#8dc86b');bg.addColorStop(.55,'#438a4f');bg.addColorStop(1,'#245d3c');bc.fillStyle=bg;[[30,42,26,24],[55,32,34,30],[82,43,25,22]].forEach(a=>{bc.beginPath();bc.ellipse(...a,0,0,Math.PI*2);bc.fill();});bc.fillStyle='rgba(220,244,154,.7)';for(let i=0;i<18;i++){bc.beginPath();bc.ellipse(15+(i*19)%82,15+(i*11)%40,2.4,4,0,0,Math.PI*2);bc.fill();}bush.refresh();
 const terrain=scene.textures.createCanvas('terrain-texture',512,100),tc=terrain.getContext(),soil=tc.createLinearGradient(0,0,0,100);soil.addColorStop(0,'#8fbd65');soil.addColorStop(.07,'#527d42');soil.addColorStop(.13,'#76563c');soil.addColorStop(1,'#503a2e');tc.fillStyle=soil;tc.fillRect(0,0,512,100);tc.fillStyle='#78ad53';tc.fillRect(0,0,512,5);tc.fillStyle='#b2cf70';tc.fillRect(0,5,512,2);for(let i=0;i<115;i++){const x=(i*67)%512,y=22+(i*29)%74;tc.fillStyle=i%3?'rgba(42,31,25,.22)':'rgba(190,145,94,.32)';tc.beginPath();tc.ellipse(x,y,2+(i%4),1.2+(i%2),0,0,Math.PI*2);tc.fill();}tc.strokeStyle='rgba(47,93,43,.75)';tc.lineWidth=1.3;for(let i=0;i<80;i++){const x=(i*31)%512;tc.beginPath();tc.moveTo(x,7);tc.lineTo(x-2,2+(i%4));tc.lineTo(x+2,6);tc.stroke();}terrain.refresh();
 const river=scene.textures.createCanvas('river-texture',512,228),rc=river.getContext(),water=rc.createLinearGradient(0,0,0,228);water.addColorStop(0,'#8de1e7');water.addColorStop(.18,'#3db6c6');water.addColorStop(.55,'#248ca9');water.addColorStop(1,'#234958');rc.fillStyle=water;rc.fillRect(0,0,512,228);for(let i=0;i<38;i++){const x=(i*83)%512,y=8+(i*37)%132;rc.strokeStyle=i%3?'rgba(207,250,247,.22)':'rgba(255,255,255,.36)';rc.lineWidth=1+(i%2);rc.beginPath();rc.ellipse(x,y,12+(i%5)*5,2+(i%2),0,0,Math.PI*2);rc.stroke();}for(let i=0;i<18;i++){const x=(i*61)%512,y=20+(i*43)%110;rc.fillStyle='rgba(20,77,105,.18)';rc.beginPath();rc.ellipse(x,y,7,3,0,0,Math.PI*2);rc.fill();}river.refresh();
 const surface=scene.textures.createCanvas('river-surface',512,18),sc=surface.getContext(),sg=sc.createLinearGradient(0,0,0,18);sg.addColorStop(0,'#c3ead7');sg.addColorStop(.44,'#72c6c7');sg.addColorStop(1,'#368ea0');sc.fillStyle=sg;sc.fillRect(0,0,512,18);sc.strokeStyle='rgba(255,255,255,.7)';sc.lineWidth=2;sc.beginPath();for(let x=0;x<=512;x+=8){const y=7+Math.sin(x*.035)*2; if(x===0)sc.moveTo(x,y);else sc.lineTo(x,y);}sc.stroke();surface.refresh();
}
function cullScenery(scene){
 const cam=scene.cameras.main;
 const left=cam.scrollX+(cam.width-cam.width/cam.zoom)*.5, width=cam.width/cam.zoom;
 if(Math.abs(left-(scene.lastSceneryLeft??Infinity))<64&&width===scene.lastSceneryWidth&&homeInside===scene.lastSceneryInside)return;
 scene.lastSceneryLeft=left;scene.lastSceneryWidth=width;scene.lastSceneryInside=homeInside;
 for(const {obj,radius} of scene.scenery??[]){
  const screenX=obj.x-cam.scrollX*obj.scrollFactorX-(left-cam.scrollX);
  const visible=!homeInside&&screenX+radius>=-300&&screenX-radius<=width+300;
  if(obj.visible!==visible)obj.setVisible(visible);
 }
}
function windAlongTrail(w,t,offset=0){
 const speed=Math.max(0,Number(w?.wind_speed_10m)||0),gust=Math.max(speed,Number(w?.wind_gust_10m)||0);
 const theta=w?.wind_direction_10m;
 if(speed<7&&gust<12)return 0;
 const dir=Number.isFinite(theta)?-Math.sin(theta*Math.PI/180):.36;
 const base=Math.min(1,Math.max(0,(speed-5)/48)),burst=Math.min(.38,(gust-speed)/80);
 const wave=Math.sin(t*.00185-offset*.012),flutter=Math.sin(t*.0037+offset*.028);
 return Math.max(-1,Math.min(1,dir*(base+burst*Math.max(0,wave))+.22*base*wave+.08*base*flutter));
}
function mountGroundTufts(scene){
 scene.windGrass=[];
 const chunk=768,height=32,originY=GROUND_Y-44;
 for(let left=0;left<WORLD_W;left+=chunk){
  const key='tufts-'+left,texture=scene.textures.createCanvas(key,chunk+16,height),ctx=texture.getContext();
  ctx.lineWidth=2;
  for(let i=0;i<230;i++){
   const x=45+(i*137)%WORLD_W;
   if(x<left||x>=left+chunk||(x>3900&&x<4320)||(x>8200&&x<9500)||(x>LAVA_MOUTH_X&&x<12900))continue;
   const a=x-left+5,y=GROUND_Y-18-(i%3)*2-originY;
   if(i%3===0)scene.windGrass.push({x,y:y+originY,bright:i%5===0,h:9+i%4});
   else{
    ctx.strokeStyle=i%5===0?'#c6d66bd9':'#3e8748d9';ctx.beginPath();
    ctx.moveTo(a,y);ctx.lineTo(a-3,y-9-(i%4));ctx.moveTo(a,y);ctx.lineTo(a+4,y-8);ctx.stroke();
   }
   if(i%13===0){ctx.fillStyle='#ffdf8d';ctx.beginPath();ctx.arc(a+7,y-10,3,0,Math.PI*2);ctx.fill();}
  }
  texture.refresh();
  addScenery(scene,scene.add.image(left-5+(chunk+16)/2,originY,key).setOrigin(.5,0).setDepth(1.2),(chunk+16)/2);
 }
}
function makeTree(scene,x,y,s=1){
 const d=1.1+y/10000,variant=Math.floor(x/113)%3;
 addScenery(scene,scene.add.ellipse(x+8*s,y+1,92*s,16*s,0x354334,.29).setDepth(d-.02),55*s);
 addScenery(scene,scene.add.ellipse(x,y+1,49*s,8*s,0x383b2d,.31).setDepth(d-.01),34*s);
 const key='dm-tree-'+variant;
 addScenery(scene,scene.add.image(x,y,key+'-trunk').setOrigin(.5,238/244).setScale(s).setDepth(d+.02).setName('wind-tree-trunk'),105*s);
 const crown=addScenery(scene,scene.add.image(x,y-76*s,key+'-crown').setOrigin(.5,162/244).setScale(s).setDepth(d+.02).setName('wind-tree-crown'),105*s);
 (scene.windFoliage??=[]).push({obj:crown,amount:.073});
}
function makeBush(scene,x,y,s=1){
 const d=1.2+y/10000;
 addScenery(scene,scene.add.ellipse(x,y+4,58*s,12*s,0x294a34,.18).setDepth(d),45*s);
 const bush=addScenery(scene,scene.add.image(x,y,'dm-bush').setOrigin(.5,1).setScale(s).setDepth(d+.02),70*s);
 (scene.windFoliage??=[]).push({obj:bush,amount:.044});
}
const DINO_SOUND_STORAGE='tamagotchi-sound-v1';
const DINO_SOUND_OUTPUT=.85;
const DINO_APK_PREVIEW=new URLSearchParams(location.search).get('apkDemo')==='1';
const DINO_STEP_OUTPUT=.61;
function buildDinoEarthSteps(ctx){
 const rate=24000;
 return [81,137,231].map((seed,i)=>{
  const clip=ctx.createBuffer(1,Math.floor(rate*(.12+i*.007)),rate),pcm=clip.getChannelData(0);
  let smooth=0,body=0,coarse=0;
  for(let n=0;n<pcm.length;n++){
   seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;
   const noise=(seed>>>0)/2147483648-1,t=n/rate;
   smooth+=(noise-smooth)*.29;body+=(smooth-body)*.10;coarse+=(body-coarse)*.07;
   const press=(1-Math.exp(-t*225))*Math.exp(-t*(31+i*2));
   const scatter=(1-Math.exp(-t*70))*Math.exp(-t*23);
   pcm[n]=press*(body*1.65+Math.sin(2*Math.PI*(225+i*16)*t)*Math.exp(-t*78)*.19)
    +scatter*((smooth-coarse)*.32)*(0.78+.22*Math.sin(2*Math.PI*(59+i*11)*t));
  }
  return clip;
 });
}

// Foot recordings: TinyWorlds (CC0); water: Blender Foundation / Yo Frankie! (CC BY 3.0).
// The short MP3s are bundled so gameplay never waits on an audio request.
const DINO_FOLEY_SAMPLES={"trail":["//NQxAAN6Aa090AYAixZldJSKBBY4PlDkRn4IQxowgCEEFh+UGn9QY/n1BiUd9QIYgBB3lz///wfD/5Q5///B94P//DCuZa+qm0hIuCqP9lMoT9jTh9JwD+aw/GDY/kcgk8lhOIby88SDoZL20xYO1pOr9nSnRXj47gUNOUnLZeQ1v/zUsQ9KcriwAGPYACu7GFuWijOvltS0PCTWmY/bZWr0tpbV8oiXr7lg01Y5GvKri/qHvvuLDA8NlF7Te9oI4o0lYqrcpscSFfe/v/8ie2W6Xpfb70z/T1Fq2szMuUm+/S7sjFSwKFuaDOlZMo1NQXA69pELtFE1aQCHCQCVMWICVgg//NSxAscSgreL8kYAEZIsNuFIoPFGokCopME54mUYQOrKHcWyO8cYOAA2ZQi6uee6BxygMGYSnVYYqfQbUiiJKelZTQjW0+Kj3hBzV4nvCys5XCGRUDkAsloDIJHsE4EOF97ZfTkKPHd7Sch/ziwI1SatyrgQ4LlWEkYnFEZtIMTMG3/81DEDx1LhulmKkYJQeyKZs0jmiiqCZsoquRshU/KfX+salHvrt3HdTB5H37nDWGUqKKPZ6zndqUcrDWZHmsO/Sp/msbvrsZd/y//U+sdJsQYWL2NoX+dp/sW2T9s4i9ycHuQIzoH9Qi2G/CUQIVg2VSy1YA3AlTwRbAwIEbANGsJ//NSxA4d2bLdZkmG+JojMsNNtI0PXJVgpeohaBqB9CCJwZaDqP0wsqeRJZR/S5qCUFJ8fB7XyjUlJY5B7qYwpH5u3anXMtDi6A4SIBge6ePF3hsCX0Q2G2DgKUEIlbfKuO+prpDNbkP5xPkG5oMlXIGJGwNIwsrQAIinLMDbDy0nE9D/81LEDB1hgtmHTDAAxk8WWzJOt4pN9RtqOBk6USETUx8dNyoaCVl4bLeXS5uSq8zWfGq0te6+Ntb/7uYjPH/62kRwdcFiUg1Cxc+cUEAfQPqOh1BMMb2FXDrQ6uUWXrQjE8EBwJQuB5gSMQZmFIpIpexrwvvhWvwhgAQgQotcllCHE//zUMQMHKnW2YWMSACC0csAwO3z9fAgHpE7nWkpPRXjbTKjWRN1jzk4KrJPR2nkFmNS/lSBNvpXmbHMV+fJFGBJev+/wtKMfvjfz+EHQpi5/1dKUxwiaSjbIRIAC42ixi/aXT9obcyZD5mX1//8o0HPIDTdttrcjkdrsMZICCaQrAz/81LEDh3aLvZfhkAABnA8SonJZE0omXh1lAtOxYePF4o8vclx4jB8HIKFPJhVOmxIHeHIkg+K/tTIYJRDHHC3zM7rUe3JhJRK1bQlpCftLWs/I0UQfSw/VtLs9zf9f5wiSvVxYDCwCb/uZ9YCEYBEYVYFSQGEippppY0MiglQriFg6P/zUMQMG3nuxAGJSABliJERLEgURASqFxIDBxs3QpaCo3SG4txQIXmCsETTSaWNlGINLJyrJNn8aleYjbp8ZsSXTvbVSfacYbTDHjeXkv4Vaf9JbDNvxpo+bBgCKW4CGirvPgj+Ce3Sda7u9X//0///iy/+15p+88OUim6ld7xmSiT/81LEEx9CqtmVjEAAtipe8pgEAG4eSL2DoCooYI4ijLQFIejBU57spHGiLV0u9pJA6yLvqcvp7heRe5GTDEyfVtzO7P3CcUhszDLZSDh9xA76tahNKtLupmXxl4+8bI8bH/xH/X856n2Nj+EgaK1qDb95H//9ioIIMAMIAAhAAaFJ4P/zUsQMHONmhY2KaAEGXwJQKPkIElEs/HcQhPfyWJUSYJr/lheJowozf+gSw4jUngkpd//xPimO0YUS0ySNn///RGKZj1C2uw+ny6isu////5iO4li8ZOZKNlqWqTSj/////nC8XjI2VMTVFZdMiWk4llmJJUxBTUUzLjEwMFVVVVVV//NQxA4AAANIAcAAAFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ==","//NQxAAOWAK4f0AQABITAAAU9BA4XBw4XB+H4YLg4c8oCDihx2D/rB8+oH3/J/Lh//yCwQBB3/lz//id4P/4Y9YPv//6gwqlVsllwACk4NosQk5IqMquE54+gTWos7idAgTuU4MWeRMrIGyeLIpLnVG8WpIkXexqOb/MgTYWmKHomf/zUsQ7J+sW1YWJSAGiddGugOQYNKtqKwYuVXsyxjSVbauLF4xi0fSv8NfS84sNzYyzcjsV/BEvBA2qztnlk4bNHSjD1Lmu/7GH3w9sTaTm/7CNSn7vNlHxjmS8YW94tBIJk+3fPKjt5fq6fvYXti/Z5ed/6QAFOSVjErLsGOMatPJN//NSxBEd2lrhj8YYADcKC2rKIEFUFASiBYcUwUchOQSZIuvvLLhwiuDDQKYhxbm7108ndnN4nomXE6OCBvDJxbuL1COKdwMO5rWSHqxn1rh3hRwMcH4MGD73GBAA794IOvFi4fZuhAucWT0lEYpUXNvynUqxWPSJwAUvYQJ189amYb//81DEDxsZKv5OMMUFLtyIIFImQBp0lBC1u76xT6zqIz2Di51R9u2s6nIEAbr2cob/+7s0gpKJfM3K6Jf/c/+2K7xo81p//x3/z5OuVJXvM51bna8Ogc6FNdsd8lnOu3+g9OvoDXc7uT209V5JYSiBWo0FhwrVI1lHj4FtzijjmaPW//NSxBceol7mREGHZJDoZlLfH1UVfsk/BJsSs/O+syRyQoGSSgwCoorV3jv074klpfLVOAmBEh0hK0Z6+pLCZxqtRgYw2WwZmqtGzIIg2FytK4VYJzp1wZItgZJOpJYMpYdGJHBdDkrtaSxKd2tb4aW7S2uxYBu0apRo8Izqu0uy2Uf/81LEEhvyHupMSMy8GbxlNHceOGEwLFEuEKEyGtfIq7kUI75gZjmEtMlJb69iGiWD6ZDw9+HfI2JLJ1mWj37eLnJ7kCm1sfP32kTaiSCxwYaYGDpCPyI4GhQcLPMlwK411mF711r/bo/stVWIV9pFSACdvp0tYRMHgZI245sWFWosrP/zUMQYGhlS9vZIRyCaalyq9yTEqYT2Tm6Knqx0Y0Q9xE3FhAoJtcTsibCPwQYCZsII+YFDYXDwWPHhUVHhIBBYXQYOMZVGJ3fBo6Zue+qpUoB84K0Ir/ut829YESpzh3SFVDtQBO4mw3ECha7BzIiopABrOgk1Ye2LYZcoY9Y0ghX/81LEJBfRZv8WGEdIcipAxCJnOT6ohMHRNGbqtvWLKeeI68sGiQ9zSqHDz1rGf/61nkp0gY3YRqJnFINZ4VFVkWTJmKhTDIZqlHaHn1cSIAUkDjuiYFAybnIo4TlMJ3txp5kv7MKMKJZgJyzrIf0M7LRNZSL+MTSSO1LUmjGPKdxSCf/zUMQ6GhFm7v9GGAAqJRVVLVjEqEUDEli6FnbxZCA6OAIykRfUL2+RkWLclShdYdEUDD5267rdg0e6KoYGcLoIgFcGcJgmEgSJBsCFAatYP5PQgxfYP4UEFO4l1/CfhyQDZMS6XeXROgmKRiOHhziRDCCVpHTHwW0SQJ6eGFLpdJL/81LERiwLbr8fj2gBJZL5JDWFRifByy/WYqSMf+HJKiOouDiIg8dJ1aSX/NiGOIzJgwpKG5NDklwikF0dSn6P//G8Zy+SCx9JA+mIysYYaySLo9TFJ0loorRRrR///kmanDMukwxKI5iWHaxIozEusYmuKablftU63f///////7/////zUsQLFPwM7A3AEAHUrUNl/6GNUrTf9SlmM8r/6GNKVpit9SqUsxjSmMaUrIaY0pS0CgIlgwEZQFylmMaoYCAnCgIlAIv+UBEsYCMpTP9HQMKcoCWETEFNRTMuMTAwqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"],"forest":["//NQxAAOWAK4f0AQABITAAAU9BA4XBw4XB+H4YLg4c8oCDihx2D/rB8+oH3/J/Lh//yCwQBB3/lz//id4P/4Y9YPv//6gwqlVsllwACk4NosQk5IqMquE54+gTWos7idAgTuU4MWeRMrIGyeLIpLnVG8WpIkXexqOb/MgTYWmKHomf/zUsQ7J+sW1YWJSAGiddGugOQYNKtqKwYuVXsyxjSVbauLF4xi0fSv8NfS84sNzYyzcjsV/BEvBA2qztnlk4bNHSjD1Lmu/7GH3w9sTaTm/7CNSn7vNlHxjmS8YW94tBIJk+3fPKjt5fq6fvYXti/Z5ed/6QAFOSVjErLsGOMatPJN//NSxBEd2lrhj8YYADcKC2rKIEFUFASiBYcUwUchOQSZIuvvLLhwiuDDQKYhxbm7108ndnN4nomXE6OCBvDJxbuL1COKdwMO5rWSHqxn1rh3hRwMcH4MGD73GBAA794IOvFi4fZuhAucWT0lEYpUXNvynUqxWPSJwAUvYQJ189amYb//81DEDxsZKv5OMMUFLtyIIFImQBp0lBC1u76xT6zqIz2Di51R9u2s6nIEAbr2cob/+7s0gpKJfM3K6Jf/c/+2K7xo81p//x3/z5OuVJXvM51bna8Ogc6FNdsd8lnOu3+g9OvoDXc7uT209V5JYSiBWo0FhwrVI1lHj4FtzijjmaPW//NSxBceol7mREGHZJDoZlLfH1UVfsk/BJsSs/O+syRyQoGSSgwCoorV3jv074klpfLVOAmBEh0hK0Z6+pLCZxqtRgYw2WwZmqtGzIIg2FytK4VYJzp1wZItgZJOpJYMpYdGJHBdDkrtaSxKd2tb4aW7S2uxYBu0apRo8Izqu0uy2Uf/81LEEhvyHupMSMy8GbxlNHceOGEwLFEuEKEyGtfIq7kUI75gZjmEtMlJb69iGiWD6ZDw9+HfI2JLJ1mWj37eLnJ7kCm1sfP32kTaiSCxwYaYGDpCPyI4GhQcLPMlwK411mF711r/bo/stVWIV9pFSACdvp0tYRMHgZI245sWFWosrP/zUMQYGhlS9vZIRyCaalyq9yTEqYT2Tm6Knqx0Y0Q9xE3FhAoJtcTsibCPwQYCZsII+YFDYXDwWPHhUVHhIBBYXQYOMZVGJ3fBo6Zue+qpUoB84K0Ir/ut829YESpzh3SFVDtQBO4mw3ECha7BzIiopABrOgk1Ye2LYZcoY9Y0ghX/81LEJBfRZv8WGEdIcipAxCJnOT6ohMHRNGbqtvWLKeeI68sGiQ9zSqHDz1rGf/61nkp0gY3YRqJnFINZ4VFVkWTJmKhTDIZqlHaHn1cSIAUkDjuiYFAybnIo4TlMJ3txp5kv7MKMKJZgJyzrIf0M7LRNZSL+MTSSO1LUmjGPKdxSCf/zUMQ6GhFm7v9GGAAqJRVVLVjEqEUDEli6FnbxZCA6OAIykRfUL2+RkWLclShdYdEUDD5267rdg0e6KoYGcLoIgFcGcJgmEgSJBsCFAatYP5PQgxfYP4UEFO4l1/CfhyQDZMS6XeXROgmKRiOHhziRDCCVpHTHwW0SQJ6eGFLpdJL/81LERiwLbr8fj2gBJZL5JDWFRifByy/WYqSMf+HJKiOouDiIg8dJ1aSX/NiGOIzJgwpKG5NDklwikF0dSn6P//G8Zy+SCx9JA+mIysYYaySLo9TFJ0loorRRrR///kmanDMukwxKI5iWHaxIozEusYmuKablftU63f///////7/////zUsQLFPwM7A3AEAHUrUNl/6GNUrTf9SlmM8r/6GNKVpit9SqUsxjSmMaUrIaY0pS0CgIlgwEZQFylmMaoYCAnCgIlAIv+UBEsYCMpTP9HQMKcoCWETEFNRTMuMTAwqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq","//NQxAAXUZq0xUEYAIRAepjGN5jGMbcAx4AAmiF13P///0RE67gAhN3c93c/iI7u7n6OHAwMDA3NAMDf/rgAhFg+H4nPlATD6gQBAHz4gBB3h+IDn8Hw/g+/g+f+CAIBjggcn4IO/+o5BBWt1Gp1VKgIdAecWEBCgKLl2TKuonNkjP/zUsQXH7JK6iWJMACybiZGG5Zvg7RR7FZe17wovuqYLhDxGy6BnztsNGPCIxBzJaPNQQqLx1a6ZubmoOlj0nPtoMuq8Nm+6aDMhiy6b4/Ueo1vnPIDCakCFKMkcuO2FHBoieOzsVLFA67KZZyAyY/GkXFkrcmss6zglS0Tp/SD03cR//NSxA4eC+r6T8YYARP9FeC/k1Q9IwIHnGOyL7S59hqoVTOay9wzlvH6p57f/D+fU0v3y+neo13ZxJyxiNqlYBSCWio1CzX+f/+3kVh/vzMvasas1LlO7UoymoCGFUSGNhwvtKEE7GXLmXD/Y/L2cqslEmVbs0sqVXWH1cciAJx2QAr/81DECxrR3vb2MkZobOTRmzxMkssnaKKz8ETkliMRhRICEYirmTIbqou5Drn02wylHRfrOl6ddDi4jp/dMjmo4jc37ZCjYgkBwydNIaEAodLlKTs6Of+vMGQ9edL6FsFTJR4k3t6OK4y0CV37KkmrHGSA3Il8CgemydWkGCDfJlnG//NSxBQdKmbmRDMMYD1Uky0+VFzdvsa+PUno3EPDyhLH+b/PPVUVJ60+hZFnaE0qxPL6qfsnPv/Iww+4diJmXqNTZt9y7dF6FGadNpse9mY5j3tQ+y/RAKKkzT3Vk1Drh75G7lKC77rm/MXW/31USErXR0oHLumRNzC5wAsRm3JDDKb/81LEFR0jYv72MEWwOMQgzG6J2fLftWVG3uya+djVV3hzqb7kft0np/32EG+fsKMawTCQYDWNCN+oU0wjMn0R7lLxghFMQHLudLToQBKzxSHbnSAsBGd7s/RjT3UEw2bW90seW6wKhq2IhRSFu1/WkM5AKdtgJAsobePTWpd8xOy1Uv/zUMQWGTCm+nYaRhi4kRsDQPrX06RxixAKTPGmvHmxbFlJW1YICsCNKClgwlOF2guocBohlRzwAEyhUmpiVKWYSXvL/Yh4+DblD6TjqFLA9YtEYxaNLf9EwrQ1mIdoanReQSd5DKgILAS2hCqPQvfN4yAhh8ViciSODy1dFQQEWOH/81LEJhhAwwsWGwaIDrImw2BIDMw4G1KasFzU7V0rS6iXm1BZiDzSzBGjacmT62N+xYrPpf6GhmOCNUc8zmz3IUrlIXINqhbS7/yNwICnXtMnWCgQ8OaQMoccSw2E87PziWrySigzEpMQOi+wdTWSCi6UCjS4mBlgVDJR4ZS0G0Gx4f/zUMQ7GekC8ldGGADip4+1SVpc5wlO3DirENteWsDRhJqp3zGv6D28lLXs1nep7gKtyox4BMTRERKntpiJqbtmczXcEIFkuzRwzGVEFzbZGIhJPFwtKKiEK2imCiCQHQTzUFAxHBqeahQfFCcH48eSL3LLpUdcaqImksebtedeO23/81LESCjDfvcXj1gAIxOUfP9pK0bJX+atk2u5ttPdVZus2drlnHoiatGuJqdrms3U1OqzsJtpD205Zpmqc1WqW24mf+u/j3U3ZMu7fUf8MdubU1U/7OqjuY447u7v3amybf2REaa2FYBAgABAMkAOPhcQtviUhteHojICC35sQUMhfv/zUsQbICNaiOONiAGBWD9Rlv8mzAxLo1vV8RyMiKRIcRIoiEP/+JiAkHRlSIjpHaOUZf//kWDkh9C3AGcjSWIkTws0ZwUiIV/r///DVpMnjEmS4OcLOJMipDisTJkXn/////5NFaZGyKJiUieMaKBiTlpMQU1FMy4xMDCqqqqqqqqq//NQxBAAAANIAcAAAKqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqg=="],"wood":["//NQxAAPQFaEF0kYAIRbu85/whDJoEGLoxWjeoFxWTjgQcCAIAhKOygP4n4Pjgffl38hy5/g//nLfyf/5R38pk59Tpd/////E5+BBsAIGAsntpfSZ7UPRvmAMwZADo5p8OMsIqCCOTIpR2qmGdCREDYwA0hnnJjUnhuV1hWjOjAwPP/zUsQ4J2Ii6lePYABYiIykfXFqaeo2/QydHFblyytdZtTs6dVKI3F6u7uLs11m8/TvpPU2mwZejuf/5lp/bxXmemzk758nbMG8WxtPuegTqFRbVrKOKEz4wuCIMgoHwkBktUEj7b0/RlhIAsVOAyEg+ZUQ6TlfJslSOHKN1Om8cysv//NSxBAeMW7Qr88wAxGWLW7FaOzpmVl+aQ0RaiJwTGqul0MrKZKe/tAp8Q+a7bEUza9xGWtJqu971Gs8SgVls0vhV13w+PujMpObOys7VvN3b1Lwu33/4pvx7/t607ubqdH92K9y23b9j/59SQAr5Gyv9/li9Qqsm5GtgKJzmeVVqwb/81DEDRuKTtA2eYZeExwTCCZ7CXRiGSsKM7tlT5OqOSLR+SglmMCcHpjRTdcGJH+uhEN+pucz1VQpuuU75UoqFy2WSMvD1z/hl/9//LMKgUUgyZW1cXujou3ZI1ISSMrULtQ4DKF3jkpLNd/dACoCAly3jAJCpbzG0UYMjDIxULj1//NSxBMekXaxRsMMXALmJ+IKmIvlR1sKTEt4SLywtVfx/BZ5KcG96rY3syW4pLnlqaUTu05p+FbSTa84lu2q8l3zP0nGg69kBEwKt7UwuMB8gHlGKwvBSBakr/OEjiStgf9YokVc2uFyJyq+EqYpQFCCqHKqSUnDYIWPk4DZUCiqkC7/81LEDhqBDrAOekxQVQkibTTWCAsHhc29Y6mCrfEwZ2RQWipy25CplB3LQb6jmMbzpw3RIbANAhAI5EibAFi2j1MY4KBYqwhOvrG1MJWucF4Ghd3EUz3o3j/uaEBVtbe/rUhaEPfxRw4FsVnmkl8YDsUJVKZt3naI69ejk7BGy3BPM//zUMQaGfj+vZdMGAAxhwzNpmDQWGmCx2eOX1jOBwrCKbsfDJMCFXirRs6xJFK2F1H6iRtwGjXAwA73RlENCiWSqLtzTre2I0UkOty1lfGvWQeFhYYeig9zEzGWvbax1XW57JxPO53WgGMTUKqy4r/fxpU04WdZazKHafumvgDg6Cn/81LEJyPKtr5fmEAABcSQSKqUYNGALB13QqH4qScAKKndrJZeWcWKCwfCir7TMQe6EmHZuvDf7nGXPzN61Mut8t/MLFS7r0zIdjLsdc62TJzVE/DX8/VrcXxVdd9XTasSIxh8exh3Fq3PYtSTIqVcRYohqVUqCgjjdC9CQkteIcqlKf/zUMQNFJCWKC3PGABtVUr2uLZYVbGgvYvtb/9VWBgJREHRL5UNlfnhKC0SqBoYDTxKGxL+IjwNPlpY8VDf/9Qd7VPEv+DXhwRHvqPfJVHv/waqTEFNRTMuMTAwqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqo=","//NQxAAOwE6Zl0MYAIAAIn+3bnyIieiFxEKgAYE+GFh+XB+IIIcp4Y+oEIIcvEByUDH+Jw/y4P/KO//B9//P8Hz8H//yhz+XgAgaBnkttttiOQSQ3F9UMooAQXVVwX5UqAQ6a7D0xWYJdmyIejxbDLB+jmPxkVKrwEwZbmQlMP6Q1f/zUsQ6J4I2zNeZeABksSpP0LJorlcSF6yx2OPeyOWfVTMLY52m+n8f38Vtj6r4WI39vuke0SfWqRYuJsU19btuz74t6UpT0ruu/nclonjU9sbm1/8RxKLnR8c45nDAFJC6CQzQXQtbi7ySU/7l1V/qhXiSckl228iMHSUUoQyooUVZ//NSxBIeqsb1v8kYAlkjSYpLIBpFCmn3LDK6alnUYXACQ/EiQxzGFex71iI9EZ/S5v+boe307/88mzue7VD7Ki7SnqphncETRzamR4iGlbIiYs6wi4U5P4hRsGMQKtFSZYYeAtTTv6EPNLXNvW0QmZYTny7Isr/cl65PhmDlQgfgLCP/81DEDR1parwWekY4GURwNi0BUabQfksSJMcwUlZ6xqp7Ca3BRBgwXdOEOYMGR4OY8M5RBrQ4njEI7hDpEmJMuHIVeLgZdMqGkXsVRet4oBBOGXPHHD4vQYJDnB8de0rkHsrXXQk4iplSkoABIsERAgkKiiCtDX2RKR3epBI5ATtC//NSxAwcOLrA/nmGVeUjIojSYWwtE2wlnRC6JJqIh0mQoOaPwM1RIFPogCGOhA10a8QGbQ8ov+VYrc79/6vC/30ersd8WxqT1m+R4uv9/u98+v+7ihhu3f7esv6vXyu/avPfZ2Hq/vflNVyfMmwd/35KBCAEN1tSZMN8Mp0UdaA8FkX/81LEER2pPrW2eYY9okgcIgxbYRXHI/BzT9cpNK75SuFKBjOSkqJJMooQE3kaHLNEUMFQrOpgmsPTRgNttwL7Ro65ygf2Fseqw/3fzbvrvR/91wWAd/P9yLFJ7btU6308p37+6v9m82By3aCRHkNBPyvVCq7//23JoV8OokpZBBBicv/zUMQQGfni0ZYxhl6FYfjIuhheOE/Sbz7ylw8EDA71jXMyWUSj+zKRYIMxqUZqJIKcjmakXLw8UWXGRifL/OccKeYgOiDcNNtexTZyZQekmqZo+q1NguIxp8pNRkfkjaYU9VnUEgLZhlAuzQbkLVrC6e0YGtYaZI1XsKTxl07hUUT/81LEHRpidqStTxgAuSuWLF7kFZWiDrtJnTeo1PBUyI8iKbbPwi+k3brxt73Jdf7DP7fp7Hler/5f/nnn/l6kGQ0JsWgWPId5W/zA7GksO0ofWhTaztJW/poCSA4Nx5yVX/9105dZf6tqWGNz/EsHGDeSdfB0hbAm+vmZMD6PZda/Df/zUMQpIgtmXMGZaAGg54wxNDk1r/pD2SJI0Bbhhral/5eGocpeB1F0dwsTlJX//KZKiTD3JUcJiJoSonowpsa/rUp1//8NokTzrJI3JpdQOF8oD1JU1//V///OF8snSiiiYrNVLHqOFKYmONVMQU1FMy4xMDBVVVVVVVVVVVVVVVX/81LEFQAAA0gBwAAAVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ=="],"stone":["//NQxAAUgRJsA0NgAh9d34iAb6bu8AxZ9dzi9evvixY5pg5d+AkA0HROAIBxQ2vf+lPxhZzZmf4Zn9mHAGHwfP5R0o4EPrD8H/6wQWflDnD/4ILBDDBR3//lPDH//+y+rDUQAAG8sRxteOLRiOr6x0YHTCxYKiZEf3sOjQRg/EEibv/zUsQjIRoq6ZWMWABu8HBDAkQ4eTc3J4EgejERzNI2VKA8Ey/A8Qp5AB8VlsWQI7ze3vugSYYUslqDa+P6m2V2171ke1Hbm8fH/++2Mr2vfa0WemDqi8LGJqlw+c34VDQBCR5h7//0860JG/YCqokU6EAcku3HowgytDvF8C707uH6//NSxBQekrriP8xAAiMWlqQZn2uyq9raSAnNO4X54FT1KmJ4Wpa1ZTipmV6HA1RHqg+aTKNgYzSQxpNzSr+3qq9x+1VS98zd13zc68xMf6XfytzfKca1M/8fSckngChoPvNpMLtZcVvS6z67gYJF60ke+irUQC25KRny6chtEbjJpiT/81DEDxyp3sFWSEeGQtMpo5sLRntNSaiygt6psRk8ayTl7E1uy9alCSrMp/cFTEW6hVxAMSk/6IJMpah69SIjMbHZDWCmgKASjCRQXIzY9sWPHVqUm0kNCoUow6prEKCbOOVWJjm70nhMwVtYMVafRdlKhe5LW0R+3JD2ioEHGii2//NSxBEeIl7BdkmGXyjjz2peka5aHwmubdKXY6XpFEkjmd+TZcTRJYyBvoU8UEANf/fHYZUQpVQzL14ddi8zLvYejffUj9r7efWIqxBV/HpBn3olvyt1zPFun+amIVQSicSIXH5Qsf2tp2Zp/vn4M5//G3+1jIYMAG45sNCi0TSeOTr/81LEDhtpCqo2MkzoYFHGiCQFS9MByg4sje9AaclYYXzdV9YciLJ3Liqh/RHEqkJw4kaAiYJLMh05gFVktpalqDAAU8wg6Fg5UoJqet2X4iZrSXuHxRGdOk6ksFwGZKgUqLGHvZlmpPR8jqyCjYYYAL05fYQTQJjA5R3taVoSgmfpYP/zUMQWGRkiqjYxhnCAjqRiNO5rtXmDJZYCABrALD8oGInDxbQjfchI00LhbEA8UlS8KPcxBNhACeP3UTRxjc8AyIMabxQqtVrTlbvrBBlqIuxHtlost0WM21U1ZIhAlJuIMSNoLAzyJ1kAeEukUl+Rg3ck+ApOEjKObbRbO4EXFfP/81LEJhkZIp32MYZ8K1jTdUpgikBLZ5Bp1gcpFAeAINAUqaeEwuI6yiRWyPbKDAEF8+8XPXRhJtNyHmbmKwCG4euF+/ACf8P9SEWKgFCSlJicFESrKghSMknTE0SytmINJNONKaq+gMuU5MUjmHEEsxZBuZPpWpbRlnw4ZGYkRIMG2P/zUMQ3GAE+lU5JhlzzjwpCJ0WOgwLXgwefDhxQnibTpJNbGoQjxQUXsFj9auatSv19fDv6bACAWuAqJtGQZ1Ys0m7q0AxOuyhSTZjIhamFWYrHmJHFo/vyIKFbJx1EqvTVVzRoNpqM1nktDczlZjGNN1LmcxnX+GLeUThUFTodkpH/81LETBm5yoFESYUMliooWbUJXSz1+WJKDqdtbgrljxH5LT/lfTvRDzj1BQKYmpE5MiUOAJi9OLhKakpD6Qa0RUJPLblGloJGmByJ17mv+zybCRExZ0DEnywjGLATVkQ0FQLlSAFFQyEiLrYVARIK4FIhMzSEkiwF4saCpJ/1AUk/tP/zUsRbF6kWOAIwzODTP/9STEFNRTMuMTAwqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"],"mud":["//NQxAAPwAbCN0EQAIgAJ4AIqXDD84sEHA+D63y8P7S5/iAEPP4IcuD8EBoIHC58uf+D4f+f/wf+D/5cP6A/y5/n+sHwf//Uc/8oGJJFI2LDUIBgSGhGWRq5KenwQFlzzNk9LigrKioJ6gVyi4vIozJi0gbjRtS0aI2hDjSMhX1hyv/zUsQ2J4pm7jeMSAFHX0MLkps2jUn+XH7nFk0wR6GxRw3Y2kDSE+spnY1G3PEmIeEljAMt3hJr7hL5f2qzKZb75RnXh4YNyWdDJwjKdQ7dtWtgktRfl5NPI6Dq3frurb/vnf/9/AAsByv/iruawj1SIbyALaruRyrn7DE42lAgclqL//NSxA0cemb2JcYwAKMukbYKiQHFLSAi0UmI+B+P15yH1L6kzzjbfp0ZhbP3z6kQeWLpScMk07Mkc/Y7+43nb/v7t3dtx/3+bn845KsrZYuZrLakmSxT95mjUh5BILDwVGuJKSnvyWS/rdV5nzT9DLYrhUIyhkBylgedh4EwgmhuShT/81DEER0yWuLGSYa4W1Za0Az7lbs0jTGoGLpvjm27Je9rJjaUkrzXIJZ63D4AtB11RsmC3jd9D0Pv9duZz/ud8pBCaO7vTc7l53vPQQgALrS27D5IANOMhWkNJCMWFmsg+QU1Blhq4WXQ2flHEA4zpeUHMFCcnRhdcLk655iNsoTc//NSxBEdqsbaDkmGnGnTGgDIJJL5yfiH1OjFp0VRvTPDQ7685X77IMPI7r3muyhGHn2mCVGUinfZnJiP2kFUtS+NMj1K9Imkhns1t/VVrMi1cu7cfWVf42eYaAniz3SWP01A81gf0IG1gZL6ACdNFhIocqAhBTk1bOQakwPX22ZQlGr/81LEEBnhnsy2YYcEdcSG3LtUWnbBhrratclL6ASAa5YKNPdBBpoNC0Ra4Cgp42TrDYCjdpdREb2PUjyyL1NUAniJ51JW/w0wtJWsJw7RbJfw1rvTldMqidSvVsJJ2M1yIie2quutrU23Oe0oi1BfYFTKSPGKJPhMgeSIrnNz1AWQWf/zUMQeGYHu5XYwxUrKF0GSeivnBzNbZ0pe0yMtgEFCFpv5vFdDEmv3Y7d+1Z0WzsZaQbA+MFmFAyKhV7mrOFu7QK2VJMZ5TJ/TavdjbN6c8HuNY+mUMSGAAqclBpIow+gocf9LNq5OvUW/t6LdDjRIWHgMh6DUSA3BqFgalEkGssP/81LELRp5YtLXRkAA00xPNff001asWlMsPXKLdWpF0ORTC0sUKhMF2jywAHgoHgqHRqyJwWTDT+PeVkW3Kr1qbgUVeeI6RY0FUS4Ey4WAC2OEVHJJENCLsMIik5aExGJOqC0Oo4qTpGdMOmKY6MjoQWwZn6oce86ABHZ0SaK0FQVSyv/zUMQ5Jwo+tjeMYAAU4nK6zYiyvWxDkfrrV+KqyndSCCKWm7JVJVcXNTD3r2ef3tzPyb77MsunPNZeb7s5s9P11lmLaRV///DLfMXdBJJ6BSCziSINzRQ+kPBBwMwkrWDQUPhxzy/4MEFk6+srfvWqQ8yxIBBRI40iRIzJEAgFJyL/81LEERnZ5lADxkAACkSMtpQKgXB9arUcMzFCwsLEkioqKioNQag1OkVFV9m/la2KVVFRUVFVVmZr1VblVqChYPlhrlVVflVXYoVFRU06s6CoKnaj0FQ2s7lQVcWDn////4K1TEFNRTMuMTAwVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/zUsQfAAADSAAAAABVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV"],"water":["//NQxAAW6VK1RUlIANAAHh//CHXJGMnSAkYXCgIAAAABgMEmLigUCgUEiBjJoEELXRo9UFYrRz9QhDf/72kAJitHqiBAxCc57UIZaBjN2IDgkDCz//gh6sPgg4uHy5/h/lz////D/+CCyaVkASJHmlRAQWrHOiJp36HKc/yA7Pk5nv/zUsQZHklW/tWPSAAx5hthyFDDJwSBEiYbRt5azUK69rILSbpKNI9njak5NoNn8Vgk+FVOL35ew6vzFZscHFi7xGWEooIVGDTr9aTouyYag+K0mDqUggDhyyV2vKOj2KaKCvAncs1wQdo/WzTVtJAISppscROJNo5ZOqg8mA1YBmSl//NSxBUc8eLiB8wwAOmxW7AqyZkabmdFO3NwcdVFJWzRkQ+e/WGkKDlzKNu27L7s+/HxKvzr1vOMzdWevj9vjVLJXUlEDyWOkTzAgwdQ7YzdwKYaWKW3pURQ4N0gZMwYsQbY/kUl0hR7zNJNkKASAEuyyv6q/2KLmkM/Hstj+Iw+HhT/81DEFx7iTt4mYYcU0erI6GNmnSU2YAsXJAkSXCRnhHwxw1nRLpN894UnpMPRhuxkdvqybV4+0wesur8XT7eFcp8sPmWi9kvwl5krRPPyzgeAMYGSxkutfCs/rdGNASsYack4kdJKFs6K6VsQLDuUcUWwkAgIAF29MzpDm0nt8hAQ//NSxBAdgzrqLkmEvT6AAxxVWe+3Hr3lPm02oFxjXmY7us59QSZoqgk/Hv7VPlMqC759m2w5JmDuaqo6ldN9iWsMc8mTnznOZGd6n3u+khO/7/3qu3+2tmIjN1nRSBx/iYEnSV0c/98PHsjDBidPapzV8IlSIPqgCXLKBsVkpN3VSMr/81LEEBt46vLOSYaktniBZs7JIG6Xs0ktgoNqjYQGWLeeJVVGK+GFgwzBsRAFLAkTgMqdLkWm0qcgY00GqxxAopzw0WeMNoJF5MB1MkqA4VzAwG1ItZYjcYEQHULigFf1l/hoixvKUhBD2IdTEJoAZMwIlFA9+AqQVBWYQEBIDWouEP/zUMQYGbme7qxBhjSnCdmho1VlWNRMPv8I44dgQCKAgcwvQULOklWOxZ50zPY2yEcIWFlregFoALCxFzi0i0sOQfPSkCbzIo2AlKItofbbZRQcaxFE/vyrPduTWVQQUkC+WECkSOSAQtUn4Sqkhxh6fAgoNbJoamwTN4rYik4DmEv/81LEJhoxxu7EMYY8qZu4gUpqotC6WoiDZiHVe0hGaSJeHDIy50iaeZXHCgWihsOIF5ETanzz/Tzasyhz8c6f3icgsUaAvi5lD6FzD7qPucqGNZrFZNTRChwlbFlRGILpRGoda59BrmdxZPhTNjeaHCdQ7ggqlD3DhwNUCVwsNAM8RP/zUMQzGVjC/tZKRhDKCRhhsRKcosVBp77EAsKWcotZ9KlnDDyZgaRJzYg2fub0E3hBI4mfFEI7fKoRSTC+wwp4REFGAAp5iEyqpi8209QxRRT8Xppq1snvKPBhTMOxpA25ZCI9WmDUObpTrkVypeuhYvOOXtbOdh/k40J8s3CEwyj/81LEQhpBvvLHSRgAVDCBc0dCiTVrFUWvtOPX3X6kufs1w4NU0yGV73qmUjkl20LETCWY2qu8NXN11vrdKZbCctm43D7YzhxgDuD6bRYn+Fasr5bbKYtsRpQmODl05EExGo2XlhpcuIgNFLxquAu+1Gl8eiWg3T1WtoTHazV21Nb1tv/zUsRPLcuC8v+PYAFitDypO21/NPSzyPcbtfoFFu+JCuuedZz5m22s1al92LL3pHDDjSPPnP+dtOWtM7k5M2pPTCm9i8F2c/NLqx05hWPQNLXWcy3bWZmd7JmZz/e+r1+//6uVzaZbcti1b8xVft+iXzf3LtUXwX/MY2hjPL8pSsgE//NQxA0Y+WpxRcJAAAS7M16qzM2oqDUFpxIqKrs1+pIqagsDY2GuVphaob9hYWX/2KFjoNSp0SgqGvUeUDQdXxKGxLLB2DQNZYGtYag0HBE/LHqjygaPT0qCp34Ku/iI8VO8SkxBTUUzLjEwMKqqqqqqqqqqqqqqqqqqqqqqqqqqqg==","//NQxAAUcXbBQUMoANAHP9OI7+7v7uBi3PocAAIKEnOc5CN/nO///IQhCThwOEIQmchCEkqcOBwUcD4PnBOD7wTB94IBj/ur3/BCJAQ/lHf8/ggCA0H3lwfD5QHw/l1+bdRDQ6rCAQHMIJ7tXCCcIK1kzaASQYxYaxZglAUUeAkFBP/zUsQjIgMu+jOMQABbD0LCQPqLcseTIfPuj4ww8iRCZrpJfHI9V08lRl0u59SloovWpBmo2lSzWfxSbWDJKW46f0Tv4udZ4j5pEjrT4M4+q/53r5myJmZX4/6tavhJuv/rc40eGSKj/tYsqMW1vv60mYckAktAglScdJHLr8hJYMD9//NSxBEekq7q18woAFS2sjbPXutFe0bjIiHBUedgkIgYPlFTn2VEMMEETKW0iMIkR7lM6aPobKoihXMK0MZzzp7IiGujvUhkeY6O5JWQxnNZkVWLmP6XvcyXRlKtmMJCVGw2WLVtrlyiN7T3F23eKc6sShIwmxWnMCK4CcXgjJ0t7u3/81DEDBxxauKmeYaMbR7vldWWyIEAqlI2p5Ps8Spc1b7nRSAk0oesjdDXrrq0ciiMTUR7GXC3J3HZKOIAXvQNB80k3QJjbyTXDp5NqxQcAaWsyNCiaU3Dg4t7DQhw+xQGQJgEliU0pEyb50YgiON9R2u5q2NT6+R0ldYhTK4FQcb2//NSxA8dOz7y1noEnAHakawTXMBJj7OHmnkOLHH1Eza0Mc88UcTg4GQ6HM+hiXcsw/mW+GNY10km5Uk2IsppmPNT99j5qsxcjK9VnRy90K63ZyOypUi2RTOxrk//f7t///dEcjxjNPyxRIRkqEJp18hSKr6AIQGS7dGi6oeBS0fQ1Wz/81LEEB2Srt4uYMUcZNTvRST0UT7lMT/ql9m7lCEHTH7N4YMJgnRa0VCzi1FlJyBbKfojAj7Aix0Iq/sRd+vlkRZERT9YcIoxwFpDQi4jUsRnd+tJUfr4MMAuJjHs8oYGMHtPnkKAiVArWgk5GRkmpY1yKveABAN1hp+IyqTfREAmCP/zUMQPGTD24e4wxSQmBJk5JZpGBQd+9IZqoK1OkX0cY7+xqqUaCIOAxmoWlhUAIQoabGBhZNcMrc6xx+EOXeNHpsFhcADSDWlO8iKCB4T2DllQ28+/f13Lq9IlUMvC73xfuvcQACZgTnhnGxoG6cAEpMZWAyhiEDAt2SzDL07nTcP/81LEHxkB7t3mYYYcAMCkRlBvprKhjUnHy84Z5uVR4Vd/hIo7vw8kkzXqGl+L0jypijgKRQaCqnkhQ4TxTTM2Pm0PvhRjq//+/qHHCF69kUcc36IWAhKV5VxEOhpCBoFUeKTSSkoYDYLkEwiukkwS4GLKmT5kwJAhQAiady67m3os5//zUMQxGany6i5IxPQNo+hUQb7BiVtWq/TR9y9WR7zA1YeJShYkMAxt6QeQxK+xambh4x7mUK61E///TcLi1ljiq02RAEgP6YfnrNjvdAAHHyhYpETOW3BO4woPuxiBYrA1g0dGAktrqTAuJiCnmyaUCEc2h5AgIQigKME7bWyLhpD/81LEPxcAxvIFRhAAQo/st+3WXNVbT5wAVcqDVjRoc10saSjlsolD00tbFwBDLhJgghDLt60rVF7vxktZUwGEThC1g3k64h6AMeKSyHFkxOHhSvEEwLtjGwDAajgSxoBQe6NCUl4UHxqcmJ0SVxfruaYrSv90jLR7h05ValvO5n5VIP/zUsRZL+vO0jWPYAD0aP4ui5ZExESVjLC9uZ+ss9MpsVmCi8FLHTDU1hu61+/q3tY2KtvtaazXa3tZikJz91vdNMy2u2o31urBlmaU7ZyZZmcrM/lrNfSlV7K2bb7Vvy399Hn7V3r1yu7s5b8mcenChXESGkIBgAxH/VUmbDATahQE//NQxA8aCdp5l8MoAATUBWBhR/MZxEBQBFlDodDpUAYAg60zzGMWhhIxpTGM+iGmN5jTGqUrZStQ3//0MLMIg6sFXkoiPEZ0ROPfiL/BqegqdK/BVR4sDT9YKjA5EQd9Z3WCqw1LVUxBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVQ=="]};
// Short original effects, generated once when a player enables audio.
const DINO_CUE_MIX={bite:.83,sip:.78,ballTap:.76,washSplash:.54,landSoft:.64,fruitPick:.58,gemPick:.65,muckPlof:.67,fireCrackle:.36,fanBreeze:.30,bedRustle:.46,litterScoop:.52,greetChirp:.49,kissPop:.49,teaseRasp:.43,confettiRustle:.46,boardTap:.48,crystalTouch:.44,roundWin:.43,roundDraw:.40,roundLoss:.37};
const DINO_CUE_TIMES={bite:.116,sip:.172,ballTap:.113,washSplash:.245,landSoft:.142,fruitPick:.105,gemPick:.238,muckPlof:.145,fireCrackle:1.04,fanBreeze:1.20,bedRustle:.33,litterScoop:.23,greetChirp:.27,kissPop:.141,teaseRasp:.223,confettiRustle:.296,boardTap:.128,crystalTouch:.139,roundWin:.351,roundDraw:.258,roundLoss:.265};
const DINO_CUE_PEAKS={bite:.38,sip:.33,ballTap:.35,washSplash:.34,landSoft:.38,fruitPick:.31,gemPick:.30,muckPlof:.36,fireCrackle:.25,fanBreeze:.24,bedRustle:.28,litterScoop:.30,greetChirp:.26,kissPop:.27,teaseRasp:.25,confettiRustle:.29,boardTap:.32,crystalTouch:.29,roundWin:.27,roundDraw:.25,roundLoss:.24};
function makeDinoCue(ctx,kind,variant){
 const rate=24000,duration=DINO_CUE_TIMES[kind];
 const buf=ctx.createBuffer(1,Math.floor(rate*duration),rate),pcm=buf.getChannelData(0);
 let seed=9031+variant*7819,body=0,detail=0,phase=0,peak=0;
 const env=(t,attack,decay)=>t>=0?(1-Math.exp(-t*attack))*Math.exp(-t*decay):0;
 for(let n=0;n<pcm.length;n++){
  seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;
  const noise=(seed>>>0)/2147483648-1,t=n/rate;
  detail+=(noise-detail)*.34;body+=(detail-body)*.10;
  let sample;
  if(kind==='bite'){
   const snap=env(t,950,94)+.73*env(t-.013,780,116)+.35*env(t-.039,640,86);
   sample=(detail-body*.76)*snap+(body*.44)*env(t,300,30);
  }else if(kind==='sip'){
   phase+=2*Math.PI*(225+variant*14+150*Math.sin(Math.min(1,t/.107)*Math.PI)-360*t)/rate;
   const liquid=env(t-.019,110,28),bubble=.52*env(t-.081,230,41);
   sample=(detail-body*.62)*env(t,165,27)*.62+Math.sin(phase)*(liquid+bubble)*.43+Math.sin(phase*1.86)*bubble*.14;
  }else if(kind==='washSplash'){
   const spray=env(t,100,14)+.42*env(t-.06,610,47)+.25*env(t-.131,420,39);
   phase+=2*Math.PI*(365+variant*23-480*t)/rate;
   sample=(detail-body*.8)*spray+Math.sin(phase)*.12*env(t-.06,170,39);
  }else if(kind==='landSoft'){
   const knock=env(t,540,58),scuff=env(t-.012,225,38);
   sample=Math.sin(2*Math.PI*(142+variant*9)*t)*knock*.63+(body*.64+(detail-body)*.18)*scuff;
  }else if(kind==='fruitPick'){
   phase+=2*Math.PI*(425+variant*10-740*t)/rate;
   sample=Math.sin(phase)*env(t,630,58)*.63+(detail-body)*env(t,780,109)*.56;
  }else if(kind==='gemPick'){
   const shine=env(t,390,19),echo=env(t-.048,330,26);
   sample=Math.sin(2*Math.PI*960*t)*shine*.57+Math.sin(2*Math.PI*1437*t)*shine*.22+Math.sin(2*Math.PI*1281*t)*echo*.33;
  }else if(kind==='boardTap'){
   const f=288+variant*17;
   sample=(Math.sin(2*Math.PI*f*t)*.56+Math.sin(2*Math.PI*f*1.72*t)*.16)*env(t,790,65)+(detail-body)*env(t,980,110)*.36;
  }else if(kind==='crystalTouch'){
   const f=946+variant*11;
   sample=(Math.sin(2*Math.PI*f*t)*.63+Math.sin(2*Math.PI*f*1.526*t)*.21)*env(t,530,43);
  }else if(kind==='roundWin'||kind==='roundDraw'||kind==='roundLoss'){
   const notes=kind==='roundWin'?[523,659,784]:kind==='roundDraw'?[494,494]:[494,392];
   sample=notes.reduce((out,f,i)=>{
    const q=t-i*(kind==='roundWin'?.082:.095),phase=2*Math.PI*f*q;
    return out+(Math.sin(phase)+.18*Math.sin(phase*2))*env(q,130,kind==='roundWin'?20:29);
   },0);
  }else if(kind==='greetChirp'){
   const note=t<.106?t:t-.114,second=t>=.106;
   const f=(second?475:394)+variant*13+(second?140:125)*Math.sin(Math.PI*Math.min(1,Math.max(0,note)/.15));
   phase+=2*Math.PI*f/rate;
   sample=(Math.sin(phase)+.25*Math.sin(phase*2)+.09*body)*env(note,115,second?24:33);
  }else if(kind==='kissPop'){
   phase+=2*Math.PI*(675+variant*24-2800*t)/rate;
   sample=Math.sin(phase)*env(t,560,56)*.49+(detail-body*.64)*env(t-.008,700,48)*.55;
  }else if(kind==='teaseRasp'){
   phase+=2*Math.PI*(189+variant*15-286*t)/rate;
   const trill=.58+.42*Math.sin(phase*.30);
   sample=(Math.sin(phase)*.34+Math.sin(phase*2)*.10+(detail-body)*.55)*trill*env(t,72,17);
  }else if(kind==='confettiRustle'){
   const paper=env(t,260,32)+.59*env(t-.054,440,48)+.37*env(t-.116,520,45)+.22*env(t-.185,440,39);
   sample=((detail-body)*.7+noise*.15)*paper+Math.sin(2*Math.PI*(165+variant*8)*t)*env(t,760,66)*.11;
  }else if(kind==='fireCrackle'){
   const spark=env(t-.075,730,105)+.73*env(t-.213,540,87)+.54*env(t-.335,810,124)+.77*env(t-.57,910,100)+.59*env(t-.712,620,97)+.37*env(t-.855,520,112);
   sample=(noise*.31+detail*.50+body*.13)*spark+(body*.18)*env(t,15,2.4);
  }else if(kind==='fanBreeze'){
   const speed=Math.min(1,t/.36),tail=Math.min(1,(duration-t)/.52);
   phase+=2*Math.PI*(58+62*speed+variant*3)/rate;
   const gust=(.88+.12*Math.sin(phase*.25))*Math.min(1,t/.19)*tail*tail;
   sample=(body*.72+(detail-body)*.21+Math.sin(phase)*.046+Math.sin(phase*2)*.020)*gust;
  }else if(kind==='bedRustle'){
   const cloth=env(t,32,12)+.51*env(t-.105,49,22);
   sample=(body*.77+(detail-body)*.30)*cloth+Math.sin(2*Math.PI*114*t)*env(t-.149,86,26)*.065;
  }else if(kind==='litterScoop'){
   const grit=env(t,38,19)+.53*env(t-.076,48,31);
   sample=((detail-body)*.58+noise*.23+body*.22)*grit+Math.sin(2*Math.PI*(338+variant*16)*t)*env(t-.119,650,95)*.11;
  }else if(kind==='muckPlof'){
   phase+=2*Math.PI*(185+variant*13-440*t)/rate;
   sample=Math.sin(phase)*env(t,345,27)*.62+(body*.79+detail*.20)*(env(t,360,27)+.35*env(t-.038,280,55));
  }else{
   const ring=142+variant*12,contact=env(t,530,61);
   sample=(Math.sin(2*Math.PI*ring*t)*.72+Math.sin(2*Math.PI*(ring*2.08)*t)*.21)*contact+(detail-body)*env(t,920,112)*.49;
  }
  pcm[n]=sample*Math.min(1,(duration-t)*130);peak=Math.max(peak,Math.abs(pcm[n]));
 }
 if(peak>0){const target=DINO_CUE_PEAKS[kind];for(let n=0;n<pcm.length;n++)pcm[n]*=target/peak;}
 return buf;
}
let dinoSoundEnabled=true,dinoAudioContext=null,dinoAudioMaster=null,dinoAudioGestureAt=-Infinity;
const dinoFoley=new Map(),dinoFoleyIndex=new Map(),dinoFoleyOnsets=new WeakMap();
try{dinoSoundEnabled=localStorage.getItem(DINO_SOUND_STORAGE)!=='off';}catch(_){}
function syncDinoAudioSetting(){
 const b=$('#dinoSoundToggle'),description=$('#dinoSoundDetail'),supported=!!(window.AudioContext||window.webkitAudioContext);
 if(!b||!description)return;
 b.disabled=!supported;b.checked=supported&&dinoSoundEnabled;
 description.textContent=!supported?'Este navegador no permite audio.':dinoSoundEnabled?'Se oyen los pasos, el ambiente y las reacciones de Dino.':'Silenciado en este dispositivo.';
}
function openDinoAudio(){
 if(!dinoSoundEnabled)return Promise.resolve(false);
 try{
  const Audio=window.AudioContext||window.webkitAudioContext;if(!Audio)return Promise.resolve(false);
  if(!dinoAudioContext){
   const ctx=dinoAudioContext=new Audio(),volume=dinoAudioMaster=ctx.createGain(),limiter=ctx.createDynamicsCompressor();
   limiter.threshold.value=-7;limiter.knee.value=0;limiter.ratio.value=12;limiter.attack.value=.003;limiter.release.value=.105;
   volume.connect(limiter);limiter.connect(ctx.destination);
   const decoded=new Map();
   dinoFoley.set('trail',buildDinoEarthSteps(ctx));
   for(const cue of Object.keys(DINO_CUE_MIX))dinoFoley.set(cue,[0,1,2].map(n=>makeDinoCue(ctx,cue,n)));
   for(const [ground,clips] of Object.entries(DINO_FOLEY_SAMPLES)){
    if(ground==='trail')continue;
    const group=[];dinoFoley.set(ground,group);
    clips.forEach((encoded,i)=>{
     if(!decoded.has(encoded)){
      const bytes=Uint8Array.from(atob(encoded),char=>char.charCodeAt(0));
      decoded.set(encoded,new Promise(resolve=>ctx.decodeAudioData(bytes.buffer,resolve,()=>resolve(null))).catch(()=>null));
     }
     void decoded.get(encoded).then(clip=>{
      if(!clip)return;
      if(!dinoFoleyOnsets.has(clip)){
       const pcm=clip.getChannelData(0),win=Math.ceil(clip.sampleRate*.002),limit=Math.floor(clip.sampleRate*.12);
       // Start at the recorded transient, not the silence added by MP3 encoding.
       let onset=0;
       for(let n=0;n+win<Math.min(pcm.length,limit);n+=win){
        let e=0;for(let j=n;j<n+win;j++)e+=pcm[j]*pcm[j];
        if(e/win>.00032){onset=Math.max(0,(n-2*win)/clip.sampleRate);break;}
       }
       dinoFoleyOnsets.set(clip,onset);
      }
      group[i]=clip;
     });
    });
   }
  }
  dinoAudioMaster.gain.value=DINO_SOUND_OUTPUT;
  return Promise.resolve(dinoAudioContext.state==='running'?null:dinoAudioContext.resume()).then(()=>dinoAudioContext.state==='running').catch(()=>false);
 }catch(_){return Promise.resolve(false);}
}
// Round off gravel/soil transients and keep the hollow knocks for timber.
const DINO_STEP_MIX={
 trail:{gain:.34,cutoff:1520,attack:.004,maxStrength:.84},forest:{gain:.33,cutoff:1720,attack:.005,maxStrength:.84},
 mud:{gain:.40,cutoff:1380,attack:.004,maxStrength:.84},stone:{gain:.65,cutoff:2380,attack:.003},
 wood:{gain:.72,cutoff:0,attack:0},
};
function playDinoGulp(ctx,now){
 // Two short, descending bubbles: the small lip pop and the soft swallow.
 const pop=[
  {delay:0,duration:.084,from:490,to:208,level:.24,type:'sine'},
  {delay:.060,duration:.153,from:298,to:117,level:.31,type:'triangle'},
 ];
 const cutoff=ctx.createBiquadFilter();cutoff.type='lowpass';cutoff.frequency.value=870;cutoff.connect(dinoAudioMaster);
 let count=pop.length;
 for(const {delay,duration,from,to,level,type} of pop){
  const voice=ctx.createOscillator(),gain=ctx.createGain(),t=now+delay;
  voice.type=type;voice.frequency.setValueAtTime(from,t);voice.frequency.exponentialRampToValueAtTime(to,t+duration*.71);
  gain.gain.setValueAtTime(.0001,t);gain.gain.exponentialRampToValueAtTime(level,t+.013);
  gain.gain.exponentialRampToValueAtTime(.0001,t+duration);
  voice.connect(gain);gain.connect(cutoff);
  voice.onended=()=>{voice.disconnect();gain.disconnect();if(--count===0)cutoff.disconnect();};
  voice.start(t);voice.stop(t+duration);
 }
}
function playDinoSound(kind,ground='trail',strength=1){
 const ctx=dinoAudioContext;if(!dinoSoundEnabled||ctx?.state!=='running'||document.hidden)return;
 try{
  const now=ctx.currentTime;
  if(kind==='gulp'){playDinoGulp(ctx,now);return;}
  if(kind!=='pet'){
   const cue=Object.hasOwn(DINO_CUE_MIX,kind),key=cue?kind:kind==='water'?'water':ground,clips=dinoFoley.get(key);
   const i=dinoFoleyIndex.get(key)??0,clip=clips?.[i%(clips.length||1)]??clips?.find(Boolean);
   if(!clip)return;
   dinoFoleyIndex.set(key,i+1);
   const voice=ctx.createBufferSource(),volume=ctx.createGain();
   const ageRate=kind==='step'?({Bebé:1.04,Joven:1,Adulto:.955,Anciano:.93})[ageInfo().stage]??1:1;
   voice.buffer=clip;voice.playbackRate.value=ageRate*(.972+Math.random()*.056);
   const mix=kind==='step'?(DINO_STEP_MIX[key]??DINO_STEP_MIX.trail):null;
   const level=(cue?DINO_CUE_MIX[kind]:mix?mix.gain*DINO_STEP_OUTPUT:.77)*Math.min(strength,mix?.maxStrength??Infinity)*(i%2?.91:1);
   if(mix?.attack){
    volume.gain.setValueAtTime(level*.31,now);volume.gain.linearRampToValueAtTime(level,now+mix.attack);
   }else volume.gain.value=level;
   let tone;
   if(mix?.cutoff){
    tone=ctx.createBiquadFilter();tone.type='lowpass';tone.frequency.value=mix.cutoff;tone.Q.value=.12;
    voice.connect(tone);tone.connect(volume);
   }else voice.connect(volume);
   volume.connect(dinoAudioMaster);
   voice.onended=()=>{voice.disconnect();tone?.disconnect();volume.disconnect();};voice.start(now,dinoFoleyOnsets.get(clip)??0);
   return {voice,volume};
  }
  const voice=ctx.createOscillator(),volume=ctx.createGain(),filter=ctx.createBiquadFilter(),duration=.19;
  voice.type='triangle';voice.frequency.setValueAtTime(272,now);voice.frequency.exponentialRampToValueAtTime(411,now+.071);voice.frequency.exponentialRampToValueAtTime(235,now+duration);
  filter.type='lowpass';filter.frequency.value=1500;
  volume.gain.setValueAtTime(.0001,now);volume.gain.exponentialRampToValueAtTime(.245,now+.016);volume.gain.exponentialRampToValueAtTime(.0001,now+duration);
  voice.connect(filter);filter.connect(volume);volume.connect(dinoAudioMaster);
  voice.onended=()=>{voice.disconnect();filter.disconnect();volume.disconnect();};voice.start(now);voice.stop(now+duration);
 }catch(_){}
}
// One quiet layer at a time; wildlife calls are occasional, not a music loop.
const DINO_AMBIENCE={rain:.10,windowRain:.069,shelteredRain:.043,wind:.073,caveAir:.050,crickets:.078};
const dinoAmbientBuffers=new Map(),dinoAmbientPlaying=new Set();
let dinoAmbientVoice=null,dinoAmbientKind=null,dinoAmbientNext=0,dinoAmbientTick=-Infinity;
function dinoAmbienceAt(x,weather,day,insideType=null,privatePlot=false){
 const wet=dinoRainNow(weather),wind=Math.max(0,Number(weather?.wind_speed_10m)||0);
 if(insideType)return wet?(rainHasWindow(insideType)?'windowRain':'shelteredRain'):null;
 if(!privatePlot&&x<=WORLD_W&&x>=LAVA_MOUTH_X)return 'caveAir';
 if(wet)return 'rain';
 if(privatePlot)return null;
 const forest=x>4320&&x<=8500&&!onSharedPlaza(x);
 if(wind>=18&&(forest||x>2500&&x<3900||x>=LAVA_ZONE_START&&x<LAVA_MOUTH_X))return 'wind';
 if(forest&&day===false&&wind<14)return 'crickets';
 return null;
}
function makeDinoAmbience(ctx,kind){
 const chirp=kind==='crickets',rain=kind.endsWith('Rain')||kind==='rain',rate=22050,n=Math.round(rate*(chirp?1.38:8)),overlap=chirp?0:rate/4|0;
 const clip=ctx.createBuffer(1,n,rate),out=clip.getChannelData(0),tail=new Float32Array(overlap);
 let state=1731+[...kind].reduce((a,c)=>a*31+c.charCodeAt(0),0),low=0,mid=0,drop=0,phase=0;
 for(let i=0;i<n+overlap;i++){
  const t=i/rate;state=(Math.imul(state,1664525)+1013904223)|0;
  const noise=state/2147483648;
  low+=(noise-low)*.028;mid+=(noise-mid)*(kind==='rain'?.34:kind==='windowRain'?.17:.08);
  let sample;
  if(chirp){
   const q=(t+.03)%(.217),call=Math.sin(Math.PI*Math.min(1,Math.max(0,(q-.020)/.066)));
   const phrase=Math.min(1,t/.09,(1.38-t)/.12);
   phase+=2*Math.PI*(2560+130*Math.sin(2*Math.PI*t*.83)-820*q)/rate;
   sample=(Math.sin(phase)+.23*Math.sin(phase*1.76))*call*call*phrase*.19;
  }else if(rain){
   if(noise>.996)drop=Math.min(.57,drop+.25);
   drop*=.96;
   const body=kind==='rain'?mid*.52+(noise-mid)*.045:mid*.24+low*.13;
   sample=(body+drop*(noise-mid)*(kind==='rain'?.41:.20))*(.91+.09*Math.sin(t*Math.PI*.79));
  }else{
   const gust=.59+.22*Math.sin(t*1.86)+.15*Math.sin(t*3.23-.8);
   sample=(low+(mid-low)*(kind==='wind'?.25:.12))*gust*(kind==='wind'?.85:.78);
  }
  if(i<n)out[i]=sample;else tail[i-n]=sample;
 }
 // Join the actual continuation of the waveform to the start.
 for(let i=0;i<overlap;i++){
  const mix=.5-.5*Math.cos(Math.PI*i/overlap);out[i]=out[i]*mix+tail[i]*(1-mix);
 }
 return clip;
}
function stopDinoAmbience(immediate=false){
 const voice=dinoAmbientVoice;dinoAmbientVoice=null;dinoAmbientKind=null;dinoAmbientNext=0;
 if(immediate){
  dinoAmbientTick=-Infinity;
  for(const node of dinoAmbientPlaying){
   try{node.gain.disconnect();node.source.stop();}catch(_){}
  }
  dinoAmbientPlaying.clear();return;
 }
 if(!voice)return;
 try{
  const {source,gain,level,started}=voice,now=dinoAudioContext.currentTime;
  const g=gain.gain;g.cancelScheduledValues(now);
  g.setValueAtTime(level*Math.min(1,(now-started)/.28),now);g.linearRampToValueAtTime(0,now+.22);
  source.stop(now+.23);
 }catch(_){}
}
function updateDinoAmbience(time){
 const ctx=dinoAudioContext;
 if(!gameStarted||!dinoSoundEnabled||ctx?.state!=='running'||document.hidden)return;
 if(time>=dinoAmbientTick&&time-dinoAmbientTick<420)return;
 dinoAmbientTick=time;
 const kind=dinoAmbienceAt(player.x,localWeather,worldSceneLight?.isDay,homeInside?effectiveShelter().type:null,!!plotReturn);
 if(kind!==dinoAmbientKind){
  stopDinoAmbience();dinoAmbientKind=kind;
  if(kind==='crickets')dinoAmbientNext=ctx.currentTime+1.5;
 }
 if(!kind||dinoAmbientVoice||ctx.currentTime<dinoAmbientNext)return;
 try{
  let buffer=dinoAmbientBuffers.get(kind);
  if(!buffer){buffer=makeDinoAmbience(ctx,kind);dinoAmbientBuffers.set(kind,buffer);}
  const source=ctx.createBufferSource(),gain=ctx.createGain(),now=ctx.currentTime,level=DINO_AMBIENCE[kind];
  source.buffer=buffer;source.loop=kind!=='crickets';
  if(!source.loop){
   source.playbackRate.value=.94+Math.random()*.12;
   dinoAmbientNext=now+9+Math.random()*9;
  }
  gain.gain.setValueAtTime(0,now);gain.gain.linearRampToValueAtTime(level,now+.28);
  source.connect(gain);gain.connect(dinoAudioMaster);
  const voice={source,gain,level,started:now};dinoAmbientVoice=voice;dinoAmbientPlaying.add(voice);
  source.onended=()=>{source.disconnect();gain.disconnect();dinoAmbientPlaying.delete(voice);if(dinoAmbientVoice===voice)dinoAmbientVoice=null;};
  source.start(now);
 }catch(_){stopDinoAmbience(true);}
}
// The same rolling layer follows wheel motion, independent of graphical effects.
let dinoScooterClip=null,dinoScooterVoice=null;
function makeScooterRoll(ctx){
 const rate=22050,n=rate*3,overlap=rate/4|0,b=ctx.createBuffer(1,n,rate),out=b.getChannelData(0),tail=new Float32Array(overlap);
 let seed=217026,low=0,mid=0,grit=0;
 for(let i=0;i<n+overlap;i++){
  seed=(Math.imul(seed,1664525)+1013904223)|0;
  const noise=seed/2147483648,t=i/rate;
  low+=(noise-low)*.042;mid+=(noise-mid)*.19;
  grit=grit*.96+(noise>.996?.13:0);
  const tread=.85+.09*Math.sin(t*37)+.06*Math.sin(t*22.2);
  const value=(mid*.84-low*.36+(noise-mid)*(.042+grit*.25))*tread;
  if(i<n)out[i]=value;else tail[i-n]=value;
 }
 for(let i=0;i<overlap;i++){
  const f=.5-.5*Math.cos(Math.PI*i/overlap);out[i]=out[i]*f+tail[i]*(1-f);
 }
 return b;
}
function stopScooterRoll(immediate=false){
 const v=dinoScooterVoice;if(!v)return;
 if(immediate){
  dinoScooterVoice=null;v.gain.disconnect();
  try{v.source.stop();}catch(_){}
  return;
 }
 if(v.stopping)return;
 v.stopping=true;
 const now=dinoAudioContext.currentTime;
 v.gain.gain.cancelScheduledValues(now);
 v.gain.gain.setTargetAtTime(0,now,.022);v.source.stop(now+.105);
}
function syncScooterRoll(scene,grounded,wet,puddle){
 const r=scene.scooter,b=player.body,ctx=dinoAudioContext;
 const former=scene.lastRollX;scene.lastRollX=player.x;
 const dx=Math.abs(player.x-former),speed=Math.abs(b.velocity.x);
 if(r?.sku!=='scooter'||!grounded||isSleeping||homeInside||wet||!dinoSoundEnabled||
    ctx?.state!=='running'||document.hidden||!Number.isFinite(dx)||dx<.07||dx>60||speed<14){
  stopScooterRoll();return;
 }
 if(dinoScooterVoice?.stopping)return;
 try{
  const now=ctx.currentTime;
  if(!dinoScooterVoice){
   const source=ctx.createBufferSource(),filter=ctx.createBiquadFilter(),gain=ctx.createGain();
   source.buffer=dinoScooterClip??=makeScooterRoll(ctx);source.loop=true;
   filter.type='lowpass';filter.Q.value=.16;filter.frequency.value=820;
   gain.gain.value=0;source.connect(filter);filter.connect(gain);gain.connect(dinoAudioMaster);
   const v={source,gain,filter,next:0};dinoScooterVoice=v;
   source.onended=()=>{source.disconnect();filter.disconnect();gain.disconnect();if(dinoScooterVoice===v)dinoScooterVoice=null;};
   source.start(now);
  }
  const v=dinoScooterVoice;
  if(now<v.next)return;
  v.next=now+.058;
  const speedRatio=Math.min(1,speed/345),surface=dinoStepSurface(player.x,puddle);
  const tone=surface==='stone'?1620:surface==='mud'?680:surface==='forest'?870:1120;
  v.source.playbackRate.setTargetAtTime(.68+.76*speedRatio,now,.04);
  v.filter.frequency.setTargetAtTime(tone,now,.04);
  v.gain.gain.setTargetAtTime((surface==='stone'?.133:.113)*(.24+.76*speedRatio),now,.038);
 }catch(_){stopScooterRoll(true);}
}
const DINO_CONTACT_GAITS=new Set(['dino-walk','dino-run','dino-tired-walk','dino-tired-run']);
function dinoFootPlant(scene,dino,canStep){
 const anim=dino.anims,index=anim.currentFrame?.index;
 if(!canStep||!anim.isPlaying||!DINO_CONTACT_GAITS.has(anim.currentAnim?.key)){
  scene.dinoFootFrame=null;return false;
 }
 if(index===scene.dinoFootFrame)return false;
 scene.dinoFootFrame=index;
 // Each six-frame walk/run cycle has two planted paws; play only on the visible frame.
 return index===3||index===6;
}
function dinoStepSurface(x,puddle){
 if(homeInside){
  const style=(guestShelter?.look??effectiveShelter()).type;
  return style==='tent'?'trail':(['cave','castle','garage','palace'].includes(style)||['tile','stone'].includes(activeRoomFinish().floor))?'stone':'wood';
 }
 if(puddle)return 'mud';
 if(onSharedPlaza(x)||(x>8500&&x<=WORLD_W))return 'stone';
 return x>4320&&x<=8500?'forest':'trail';
}

const DINO_EFFECTS_STORAGE='tamagotchi-effects-v1';
const dinoEffectsMedia=window.matchMedia?.('(prefers-reduced-motion: reduce)');
let dinoEffectsMode='auto';
try{
 const saved=localStorage.getItem(DINO_EFFECTS_STORAGE);
 if(saved==='light'||saved==='full')dinoEffectsMode=saved;
}catch(_){}
function lighterDinoEffects(){return dinoEffectsMode==='light'||dinoEffectsMode==='auto'&&!!dinoEffectsMedia?.matches;}
function syncDinoEffectsSetting(){
 const control=$('#dinoEffectsMode'),description=$('#dinoEffectsModeDetail'),lite=lighterDinoEffects();
 if(control)control.value=dinoEffectsMode;
 if(description)description.textContent=(dinoEffectsMode==='auto'?(lite?'Automático: ligero. ':'Automático: completo. '):'')+
  (lite?'Menos gotas y movimiento de fondo. Dino y los controles no cambian.':'Se muestran todos los efectos del paisaje.');
}
function syncDinoAmbientTweens(scene,lite,isDay,inside){
 const key=Number(lite)+':'+Number(isDay)+':'+Number(inside);
 if(scene.ambientTweenKey===key)return;
 scene.ambientTweenKey=key;
 for(const tween of scene.weatherCloudTweens??[])if(lite||inside)tween.pause();else tween.resume();
 for(const tween of scene.weatherStarTweens??[])if(lite||inside||isDay)tween.pause();else tween.resume();
}
function reduceWindMotion(scene){return (scene.windReduce??=window.matchMedia?.('(prefers-reduced-motion: reduce)')??{matches:false}).matches;}
function updateWindScenery(scene,time){
 const hidden=homeInside||!!plotReturn;
 if(hidden){scene.windGrassArt?.setVisible(false);return;}
 const lite=lighterDinoEffects(),cam=scene.cameras.main.worldView,padding=lite?190:75;
 const viewKey=Math.floor(cam.left/(lite?145:58))+':'+Math.round(cam.width)+':'+Number(lite);
 const reduce=lite||reduceWindMotion(scene);
 const w=reduce?null:localWeather,blowing=Number(w?.wind_speed_10m)>=7||Number(w?.wind_gust_10m)>=12;
 const g=scene.windGrassArt??=(scene.add.graphics().setName('wind-trail-grass').setDepth(1.21));
 g.setVisible(true);
 if(time<(scene.windPaintAt??0)||!blowing&&viewKey===scene.windGrassView&&scene.windWasBlowing===false)return;
 scene.windPaintAt=time+55;scene.windGrassView=viewKey;scene.windWasBlowing=blowing;
 const clock=blowing?worldWeatherClock():0;
 for(const {obj,amount} of scene.windFoliage??[]){
  if(!obj.visible)continue;
  const sway=windAlongTrail(w,clock,obj.x)*amount;
  if(obj.rotation!==sway)obj.setRotation(sway);
 }
 g.clear();
 for(const tuft of scene.windGrass??[]){
  const {x,y,h}=tuft;if(x<cam.left-padding||x>cam.right+padding)continue;
  const tilt=windAlongTrail(w,clock,x)*13;
  g.lineStyle(1.65,tuft.bright?0xc6d66b:0x3e8748,.85);
  g.lineBetween(x,y,x-3+tilt,y-h);g.lineBetween(x,y,x+4+tilt*.85,y-8);
 }
}
function refreshDinoAppearance(force=false){
 if(!sceneRef||!player?.active)return;
 if(typeof Image==='function'&&!getReadyRexArt()){warmSelectedRex();return;}
 if(!force&&sceneRef.rexVisualKey===rexArtKey())return;
 if(sceneRef.activeSoccerBalls?.size){sceneRef.rexRefreshAfterBall=true;sceneRef.rexForceAfterBall||=force;return;}
 const anim=(isSleeping?'dino-sleep':player.anims.currentAnim?.key)||'dino-idle';
 // Stop every sprite using the temporary atlas before its frames are destroyed.
 const fallbackPeers=Object.values(peerSprites).filter(peer=>peer.key==='dino'&&peer.sprite?.active);
 const animations=fallbackPeers.map(({sprite})=>[sprite,sprite.anims.currentAnim?.key||'dino-idle']);
 player.anims.stop();
 for(const [sprite] of animations)sprite.anims.stop();
 sceneRef.lifeCoat?.setVisible(false);
 for(const layer of Object.values(sceneRef.wardrobeLayers??{}))layer.sprite?.setVisible(false);
 sceneRef.textures.remove('dino');
 makeDinoTexture(sceneRef);
 player.setTexture('dino',0);
 player.anims.play(anim,true);
 for(const [sprite,key] of animations){
  sprite.setTexture('dino',0);
  if(sprite.visible)sprite.anims.play(key,true);
 }
}
function reflectPetSex(){
 const marker=$('#petSexMark');if(!marker)return;
 const female=sex==='hembra',label=female?'Hembra':'Macho';
 marker.textContent=female?'♀':'♂';marker.setAttribute('aria-label',label);marker.title=label;
}
function updateHud(){
 updateHomeCareUI();syncPlanCount();
 const stars=$('#starCount');if(stars){const amount=walletFresh?String(walletBalance.stars??0):'—';if(stars.textContent!==amount){stars.textContent=amount;stars.setAttribute('aria-label',walletFresh?amount+' estrellas del juego':'Estrellas del juego: saldo no disponible');}}const gc=$('#gemCount');if(gc)gc.textContent=walletFresh?walletBalance.diamonds:gems;updateDaily();
 const age=ageInfo();paintPetAge(age);if(player&&lastAgeStage&&age.stage!==lastAgeStage){careMemory=writeDinoAlbumStage(careMemory,age.stage,careCalendarDay());renderDinoAlbum();saveProgress();refreshDinoAppearance();player.setScale(1.05*age.scale);if(!homeInside){player.body.reset(outdoorSpawnX(player.x),Math.min(player.y,OUTDOOR_SPAWN_Y));sceneRef.wasGrounded=false;}toast('🎉 ¡'+petName+' ha cambiado de etapa! Ahora es '+age.stage.toLowerCase()+'.');}lastAgeStage=age.stage;
 for(const [k,v] of Object.entries(meters)){const el=$('#'+k);if(el)el.value=Math.round(v);}const inv=$('#inventory');if(inv)inv.textContent=walletFresh?walletBalance.apples:inventory;
 $('#quest').textContent=meters.hunger<35?'🍎 ¡Consigue manzanas!':meters.thirst<35?'💧 Bebe en la plaza, el lago, el riachuelo o en casa.':meters.clean<35?'🫧 ¡Date un baño!':homeInside&&poopCount?'💩 ¡Limpia la caja de arena!':'✨ Explora el valle y descubre sus secretos';
 const rank=$('#rank');if(rank)rank.textContent='Nivel '+(1+Math.floor(score/8))+' · '+(score>=16?'Gran explorador':'Explorador');
}
function toast(message){
 const b=$('#bubble');if(!b)return;
 clearTimeout(toast.timer);const id=toast.token=(toast.token??0)+1;
 b.textContent=String(message||'').slice(0,150);b.classList.remove('toast-in');b.hidden=!b.textContent;
 if(b.hidden)return;
 requestAnimationFrame(()=>{if(id===toast.token)b.classList.add('toast-in');});
 toast.timer=setTimeout(()=>{if(id!==toast.token)return;b.classList.remove('toast-in');b.hidden=true;b.textContent='';},2800);
}
function paintPetAge(age){
 const node=$('#petAge'),next=$('#petNextStage');
 const ageText=age.stage+' · '+age.days+(age.days===1?' día':' días');
 if(node&&node.textContent!==ageText)node.textContent=ageText;
 if(!next)return;
 const name=DINO_ALBUM_STAGES[DINO_ALBUM_STAGES.indexOf(age.stage)+1],days=age.nextStageDays;
 next.hidden=!name||days===null;if(next.hidden)return;
 const base=name+' en '+days,unit=days===1?' día':' días',full='Próxima etapa: '+base+unit;
 const stageLabel=$('#petNextStageName'),unitLabel=$('#petNextStageUnit');
 if(stageLabel.textContent!==base)stageLabel.textContent=base;
 if(unitLabel.textContent!==unit)unitLabel.textContent=unit;
 if(next.getAttribute('aria-label')!==full){next.setAttribute('aria-label',full);next.title=full;}
}
function setMood(label,emoji){
 currentMood=label;
 const node=$('#petMood'),text=emoji+' '+label;if(node&&node.textContent!==text)node.textContent=text;
 const badge=$('#dinoMoodBadge');if(!badge)return;
 if(badge.textContent!==emoji)badge.textContent=emoji;
 const summary='Estado de '+petName+': '+label;
 if(badge.getAttribute('aria-label')!==summary){badge.setAttribute('aria-label',summary);badge.title=label;}
 const tone=['Llorando','Enfermo','Recuperándose','Sediento','Hambriento','Agotado','Triste','Sucio'].includes(label)?'care':'calm';
 if(badge.dataset.tone!==tone)badge.dataset.tone=tone;
}
function refreshMood(){
 syncDinoNeeds();
 const [label,emoji]=petFeeling(meters,petLife,{sleep:isSleeping,comfort:Date.now()<comfortUntil,bored:petBored});setMood(label,emoji);
 const sensation=$('#petThermal');if(sensation){
  const cold=lastThermalStatus==='cold',hot=lastThermalStatus==='hot',icon=cold?'🥶':hot?'🥵':'',info=cold?'Tiene frío':hot?'Tiene calor':'';
  sensation.hidden=!icon;if(sensation.textContent!==icon)sensation.textContent=icon;
  if(sensation.getAttribute('aria-label')!==info){sensation.setAttribute('aria-label',info);sensation.title=info;}
 }
 const btn=$('#petMedicine');if(btn)btn.hidden=!petLife.sick||petLife.treated;const quick=$('#quickWake');if(quick)quick.hidden=!homeInside||!isSleeping;
}
function petTone(){return isSleeping?0xb7c9bd:currentMood==='Enfermo'?0xb8c3ae:currentMood==='Llorando'?0xd5c8ca:currentMood==='Recuperándose'?0xe5e6cc:0xffffff;}
function petFaceWorld(dx,dy){
 const face=player.flipX?-1:1,cs=Math.cos(player.rotation),sn=Math.sin(player.rotation),x=dx*face*player.scaleX,y=dy*player.scaleY;
 return {x:player.x+x*cs-y*sn,y:player.y+dinoForegroundY()+x*sn+y*cs,face};
}
function updatePetExpression(scene,time,pose){
 if(!player?.active)return;
 const tone=petTone();if((scene.petTone!==tone||tone!==0xffffff&&!player.isTinted)&&(!specialAnim||petLife.sick||isSleeping)){scene.petTone=tone;player.setTint(tone);}
 const dirt=Math.max(0,Math.min(1,(67-meters.clean)/39));
 const coatKey=player.texture?.key==='dino-body'?'dino-body-coat':'dino-coat';
 if(scene.textures.exists(coatKey)){
  if(!scene.lifeCoat)scene.lifeCoat=scene.add.image(player.x,player.y,coatKey,0).setDepth(DINO_FRONT_DEPTH+.07);
  const coat=scene.lifeCoat;
  if(coat.texture!==scene.textures.get(coatKey))coat.setTexture(coatKey,0);
  coat.setVisible(dirt>.025);
  if(dirt>.025){
   if(coat.frame.name!==player.frame.name)coat.setFrame(player.frame.name);
   coat.setPosition(player.x,player.y+dinoForegroundY()).setRotation(player.rotation).setScale(player.scaleX,player.scaleY).setFlipX(player.flipX).setAlpha(dirt);
  }
 }else scene.lifeCoat?.setVisible(false);
 renderDinoBodyBreath(scene,time,pose);
 if(isSleeping||time<(scene.nextFeelingFx??0))return;
 const frontFace=rexPoses&&pose!=='dino-cry-standing';
 const [ex,ey]=frontFace?[-15,0]:[[10,-12],[44,-20],[46,-17],[39,-15]][rexAgeIds[ageInfo().stage]??0];
 if(pose==='dino-cry'||pose==='dino-cry-standing'){
  scene.nextFeelingFx=time+1600+Math.random()*1200;
  const eye=petFaceWorld(frontFace&&(Math.floor(time/500)%2)===0?-ex:ex,ey),drop=scene.add.ellipse(eye.x,eye.y,4.7,7.8,0xa8d9ef,.86).setStrokeStyle(.65,0xe8ffff,.8).setName('dino-tear').setDepth(DINO_FRONT_DEPTH+.22);
  scene.tweens.add({targets:drop,x:eye.x+eye.face*3,y:eye.y+22,alpha:0,scale:.66,duration:520,ease:'Quad.In',onComplete:()=>drop.destroy()});
 }else if(pose==='dino-sick'){
  scene.nextFeelingFx=time+8000+Math.random()*7000;
  const mouth=petFaceWorld(ex+28,ey+17);
  for(let i=0;i<3;i++){const puff=scene.add.circle(mouth.x+i*4*mouth.face,mouth.y-i*2,2+i,0xe0ded0,.5).setName('dino-cough').setDepth(DINO_FRONT_DEPTH+.22);
   scene.tweens.add({targets:puff,x:puff.x+mouth.face*(13+i*5),y:puff.y-6,scale:2,alpha:0,duration:470+i*55,onComplete:()=>puff.destroy()});}
 }
}
function renderDinoBodyBreath(scene,time,pose){
 if(!['dino-cold','dino-pant'].includes(pose))return;
 const cold=pose==='dino-cold';
 if(cold&&homeInside||time<(scene.nextBodyBreath??0))return;
 scene.nextBodyBreath=time+(cold?1900:2700)+Math.random()*800;
 const age=rexAgeIds[ageInfo().stage]??0;
 if(cold){
  const muzzle=petFaceWorld(age===0?37:30,age===0?-8:-10);
  for(let i=0;i<2;i++){
   const puff=scene.add.ellipse(muzzle.x+muzzle.face*(3+i*5),muzzle.y,4+i*2,3+i,0xe5f1eb,i?.22:.32).setDepth(DINO_FRONT_DEPTH+.22);
   scene.tweens.add({targets:puff,x:puff.x+muzzle.face*14,y:puff.y-6,scale:2.15,alpha:0,duration:620+i*130,onComplete:()=>puff.destroy()});
  }
 }else{
  const face=petFaceWorld([29,43,48,46][age],[-21,-34,-43,-40][age]);
  const drop=scene.add.ellipse(face.x,face.y,2.4,4.2,0xaedfe5,.65).setDepth(DINO_FRONT_DEPTH+.15);
  scene.tweens.add({targets:drop,y:drop.y+10,alpha:0,duration:510,onComplete:()=>drop.destroy()});
 }
}
function dinoBodyCue({pose='dino-idle',available,sick,mood,thermal,comfortMs=-1,stroked=false,hand=0}={}){
 if(!available||sick||pose==='dino-cry'||pose==='dino-cry-standing'||pose==='dino-sick')return null;
 if(comfortMs>=0&&comfortMs<(stroked?3150:2350)){
  if(hand&&comfortMs<630)return hand<0?'dino-lean-left':'dino-lean-right';
  return comfortMs<(stroked?570:430)?'dino-lean':'dino-soften';
 }
 if(thermal==='cold')return 'dino-cold';
 if(thermal==='hot')return 'dino-pant';
 return mood==='Triste'?'dino-sorrow':null;
}
function dinoTiredGait(scene,pose,eligible=true){
 // Recovery requires a little more energy than onset, so a walk doesn't flicker
 // between animations while passive care ticks or a saved state is reconciled.
 scene.tiredGait=meters.energy<(scene.tiredGait?37:30);
 if(!eligible||!scene.tiredGait||(pose!=='dino-walk'&&pose!=='dino-run'))return pose;
 const tired=pose==='dino-walk'?'dino-tired-walk':'dino-tired-run';
 return scene.anims.exists(tired)?tired:pose;
}
const dinoCareAnimations={eat:'dino-eat',drink:'dino-drink',wash:'dino-wash',play:'dino-play'};
function dinoIdleAttention(state,bored,eligible,time){
 if(!bored)return null;
 if(!eligible)return state?.until?{used:true,until:0}:state;
 if(state?.used)return state;
 return {used:true,until:time+1350};
}
function dinoLookAtButterfly(last,present,time){
 if(!present)return last?.seen?{seen:false,until:0,next:last.next}:last;
 if(last?.seen||time<(last?.next??0))return last;
 return {seen:true,until:time+1050,next:time+6200};
}
function dinoMotionPose({sleep,bed,grounded,vy,vx,landing,action,mood,lookUp=false,hunting=false,seated=false,canSitToCry=true}){
 if(sleep)return 'dino-sleep';
 if(bed)return 'dino-walk';
 if(!grounded)return vy<0?(hunting?'dino-hunt-jump':'dino-jump'):'dino-fall';
 if(landing)return 'dino-land';
 if(action)return action;
 if(Math.abs(vx)>13)return Math.abs(vx)<145?'dino-walk':'dino-run';
 if(mood==='Llorando')return canSitToCry?'dino-cry':'dino-cry-standing';
 if(mood==='Enfermo'||mood==='Recuperándose')return 'dino-sick';
 if(mood==='Triste')return 'dino-sad';
 if(mood==='Aburrido')return 'dino-seated';
 if(lookUp)return 'dino-look-up';
 if(seated)return 'dino-seated';
 if(mood==='Feliz')return 'dino-idle';
 if(['Triste','Agotado','Sediento','Hambriento','Incómodo','Sucio'].includes(mood))return 'dino-sad';
 return 'dino-idle';
}
function beginCareBeat(ms){
 if(!player||!sceneRef)return;
 stopDinoMealVisual();stopDinoBowl();stopDinoWash();
 touchDirection=0;resetEdgeSteering();sceneRef.petTouch=null;sceneRef.lastPlayerContact=sceneRef.time.now;sceneRef.greetingUntil=0;sceneRef.greetingPending=false;
 setMapRoute(null);autoWalkDirection=0;autoWalkUntil=0;
 sceneRef.careBeatUntil=Date.now()+ms;player.setAccelerationX(0);player.setVelocityX(0);
}
function animateAction(kind){
 const anim=dinoCareAnimations[kind];if(!player||!sceneRef||!anim)return;
 const duration=kind==='play'?1500:1150;beginCareBeat(duration);
 specialAnim=anim;specialAnimUntil=Date.now()+duration;
 player.anims.play(anim,true);
 if(kind==='play'&&!homeInside)player.setVelocityY(-300);
}
const DINO_WASH_DURATION=1850,DINO_WASH_RINSE=680;
function dinoWashStep(elapsed){
 const clamp=v=>Math.max(0,Math.min(1,v));
 const t=clamp((elapsed-DINO_WASH_RINSE)/(DINO_WASH_DURATION-DINO_WASH_RINSE));
 return {done:elapsed>=DINO_WASH_DURATION,clean:t*t*(3-2*t),foam:clamp(elapsed/240)*(1-.91*t),rinse:t};
}
function beginDinoWash(scene,where){
 if(!scene||scene.washRitual||!player?.active)return;
 beginCareBeat(DINO_WASH_DURATION+250);stopDinoReunion(scene);scene.petComfortAt=null;
 const fx=scene.washGraphics??=(scene.add.graphics().setName('dino-wash-foam').setDepth(DINO_FRONT_DEPTH+.24));
 fx.clear().setVisible(true);
 scene.washRitual={at:scene.time.now,where,amount:where==='home'?72:80,applied:0,soundPhase:0};
 specialAnim='dino-wash';specialAnimUntil=Date.now()+DINO_WASH_DURATION+250;
 player.anims.play('dino-wash',true);lastActivity='wash';
}
function stopDinoWash(scene=sceneRef,complete=false){
 const r=scene?.washRitual;if(!r)return;
 scene.washRitual=null;scene.washGraphics?.clear().setVisible(false);
 scene.careBeatUntil=0;
 if(specialAnim==='dino-wash'){specialAnim='';specialAnimUntil=0;}
 if(complete){
  meters.happiness=Math.min(100,meters.happiness+(r.where==='lake'?16:12));
  rememberPetCare('wash');toast('🫧 '+petName+' ha terminado de bañarse.');
 }
 refreshMood();updateHud();saveProgress();
}
function updateDinoWash(scene,time,move){
 const r=scene.washRitual;if(!r)return;
 if(move||!player?.active||isSleeping||plotReturn||homeInside!==(r.where==='home')||scene.scooter){stopDinoWash(scene);return;}
 const elapsed=Math.max(0,time-r.at),step=dinoWashStep(elapsed),portion=step.clean*r.amount;
 meters.clean=Math.min(100,Math.max(0,meters.clean+portion-r.applied));r.applied=portion;
 const meter=$('#clean'),value=Math.round(meters.clean);if(meter&&meter.value!==value)meter.value=value;
 if(step.done){stopDinoWash(scene,true);return;}
 const soundPhase=elapsed>1270?3:elapsed>DINO_WASH_RINSE+45?2:elapsed>145?1:0;
 if(soundPhase>r.soundPhase){r.soundPhase=soundPhase;playDinoSound('washSplash','trail',(r.where==='home'?.82:1)*(soundPhase===3?.65:1));}
 const g=scene.washGraphics,s=player.scaleX,face=player.flipX?-1:1;
 g.clear();
 // Paint a small moving foam cap along the back, with separate drifting bubbles during the rinse.
 for(let i=0;i<10;i++){
  const seed=(i*17)%41,phase=.5+.5*Math.sin(elapsed*.011+i*1.9);
  const x=player.x+face*(-36+i*5+phase*2)*s,y=player.y+dinoForegroundY()+(22-Math.sin(i*.27)*11+phase*2)*s;
  const radius=(4+seed%5)*s;
  g.fillStyle(i%3?0xdcf5f3:0xf8ffff,step.foam*(.66+.23*phase));g.fillCircle(x,y,radius);
  g.fillStyle(0xffffff,.68*step.foam);g.fillCircle(x-radius*.28,y-radius*.31,radius*.32);
 }
 for(let i=0;i<7;i++){
  const phase=((elapsed+i*163)%1080)/1080,radius=(2.6+i%3*1.4)*s;
  const x=player.x+((-26+i*9)+Math.sin(phase*5+i)*6)*s,y=player.y+dinoForegroundY()+(27-phase*56)*s;
  const alpha=(1-phase)*Math.min(1,step.foam+step.rinse*.7);
  g.fillStyle(0x9edee9,.2*alpha);g.fillCircle(x,y,radius);
  g.lineStyle(Math.max(.8,s),0xe8ffff,.77*alpha);g.strokeCircle(x,y,radius);
 }
 if(step.rinse>.03){
  const wet=r.where!=='home',y=wet?player.body.bottom+dinoForegroundY()-5:player.y+39*s;
  for(let i=0;i<5;i++){
   const phase=((elapsed+i*113)%480)/480,alpha=(1-phase)*(1-step.rinse)*.8;
   g.fillStyle(0xa6e7ef,alpha);g.fillEllipse(player.x+(i-2)*(7+phase*11)*s,y-Math.sin(phase*Math.PI)*17*s,3.8*s,5*s);
  }
  if(wet){const ring=(16+step.rinse*37)*s;g.lineStyle(1.35,0xd7f9f8,(1-step.rinse)*.54);g.strokeEllipse(player.x,y+3,ring*2,ring*.31);}
 }
}
const HOME_BOWL_X=1490,DINO_BOWL_MS=1440,DINO_BOWL_SIPS=[280,635,990];
function dinoBowlTarget(scale){const x=roomFixedX('bowl'),side=x>1840?-1:1;return x+side*Math.max(28,Math.min(53,Number(scale)*40||38));}
function dinoBowlStep(elapsed){return {count:DINO_BOWL_SIPS.filter(t=>elapsed>=t).length,done:elapsed>=DINO_BOWL_MS};}
function startDinoBowl(scene){
 if(!scene||!homeInside||plotReturn||!player?.active||scene.bowlSip||scene.dinoPlanMotion?.kind==='bowl')return;
 stopDinoReunion(scene);clearDinoOffer();scene.petComfortAt=null;scene.greetingUntil=0;scene.greetingPending=false;
 touchDirection=0;resetEdgeSteering();autoWalkDirection=0;specialAnim='';specialAnimUntil=0;scene.careBeatUntil=0;
 const target=dinoBowlTarget(player.scaleX);
 if(Math.abs(player.x-target)<9){beginDinoBowlSip(scene);return;}
 scene.dinoPlanMotion={kind:'bowl',until:Date.now()+5500};setMapRoute(target);
}
function dinoFountainStandingX(x){return SHARED_PLAZA_MID+(x<SHARED_PLAZA_MID?-64:64);}
function startDinoFountain(scene){
 if(!scene||homeInside||plotReturn||!player?.active||!onSharedPlaza(player.x)||scene.bowlSip||scene.dinoPlanMotion?.kind==='fountain')return;
 stopDinoReunion(scene);clearDinoOffer();stopDinoWash(scene);cancelNeighborGame(scene);removeScooter(scene);
 touchDirection=0;resetEdgeSteering();autoWalkDirection=0;specialAnim='';specialAnimUntil=0;scene.careBeatUntil=0;
 const target=dinoFountainStandingX(player.x);
 if(Math.abs(player.x-target)<11){beginDinoBowlSip(scene,'fountain');return;}
 scene.dinoPlanMotion={kind:'fountain',until:Date.now()+6500};setMapRoute(target);
 toast('💧 '+petName+' va a beber a la fuente.');
}
function beginDinoBowlSip(scene,source='bowl'){
 const plaza=source==='fountain';
 if(!scene||plotReturn||!player?.active||isSleeping||
   (plaza?homeInside||!onSharedPlaza(player.x):!homeInside)||
   Math.abs(player.x-(plaza?dinoFountainStandingX(player.x):dinoBowlTarget(player.scaleX)))>18)return;
 beginCareBeat(DINO_BOWL_MS+210);
 player.setFlipX(player.x>(plaza?SHARED_PLAZA_MID:roomFixedX('bowl')));lastActivity='drink';
 const fx=scene.bowlRipples??=(scene.add.graphics().setName('dino-bowl-ripples').setDepth(DINO_FRONT_DEPTH-.09));
 fx.clear().setVisible(true);
 scene.bowlSip={since:scene.time.now,count:0,source};
 specialAnim='dino-drink';specialAnimUntil=Date.now()+DINO_BOWL_MS+210;player.anims.play('dino-drink',true);
}
function stopDinoBowl(scene=sceneRef,complete=false){
 if(['bowl','fountain'].includes(scene?.dinoPlanMotion?.kind)){setMapRoute(null);player?.setVelocityX(0);}
 const sip=scene?.bowlSip;if(!sip)return;
 scene.bowlSip=null;scene.bowlRipples?.clear().setVisible(false);
 scene.careBeatUntil=0;
 if(specialAnim==='dino-drink'){specialAnim='';specialAnimUntil=0;}
 if(complete){
  meters.energy=Math.min(100,meters.energy+4);rememberPetCare('drink');
  toast(sip.source==='fountain'?'💧 '+petName+' ha bebido en la fuente.':'💧 '+petName+' termina de beber.');
 }
 refreshMood();updateHud();saveProgress();reportPetSnapshot(true);
}
function updateDinoBowl(scene,time,move){
 const r=scene.bowlSip;if(!r)return;
 const fountain=r.source==='fountain';
 if(move||plotReturn||isSleeping||!player?.active||(fountain?homeInside||!onSharedPlaza(player.x):!homeInside)){stopDinoBowl(scene);return;}
 const elapsed=Math.max(0,time-r.since),step=dinoBowlStep(elapsed);
 if(step.count>r.count){
  if(!step.done)playDinoSound('sip','trail',fountain?.93:1);
  meters.thirst=Math.min(100,meters.thirst+(fountain?22:14)*(step.count-r.count));r.count=step.count;
  const hud=$('#thirst');if(hud)hud.value=Math.round(meters.thirst);
 }
 if(step.done){stopDinoBowl(scene,true);return;}
 const g=scene.bowlRipples,y=fountain?GROUND_Y-29:roomFixedY('bowl')-2,sourceX=fountain?SHARED_PLAZA_MID+(player.x<SHARED_PLAZA_MID?-41:41):roomFixedX('bowl')+2;
 g.clear();
 for(const sipAt of DINO_BOWL_SIPS){
  const pulse=(elapsed-sipAt+80)/430;if(pulse<0||pulse>1)continue;
  const radius=4+pulse*24;
  g.lineStyle(1.35,0xe3ffff,(1-pulse)*.82);g.strokeEllipse(sourceX,y,radius*2,radius*.57);
  g.lineStyle(1,0x30798b,(1-pulse)*.48);g.strokeEllipse(sourceX,y+2,radius*1.72,radius*.46);
  if(pulse<.60)for(let i=0;i<3;i++){
   const h=Math.sin(pulse/.60*Math.PI)*(5+i*2);
   g.fillStyle(0xd0f5ff,(1-pulse)*.73);
   g.fillEllipse(roomFixedX('bowl')-5+(i-1)*(5+pulse*9),y-h,2.25,3.8);
  }
 }
}
const DINO_MEAL_VISUAL_MS=1130,DINO_MEAL_BITES=[320,585,850];
function dinoMealVisualStep(elapsed){return {bites:DINO_MEAL_BITES.filter(n=>elapsed>=n).length,done:elapsed>=DINO_MEAL_VISUAL_MS};}
function bittenAppleTextures(scene){
 const src=scene.textures.get('apple')?.getSourceImage?.();if(!src)return ['apple','apple','apple'];
 const keys=['apple','meal-apple-bite-1','meal-apple-bite-2'];
 for(const [index,key] of keys.entries()){
  if(!index||scene.textures.exists(key))continue;
  const t=scene.textures.createCanvas(key,38,34),c=t.getContext();
  c.drawImage(src,0,0);
  c.fillStyle='#ffe1a0';
  if(index===1){c.beginPath();c.ellipse(25,14,9,10,0,0,Math.PI*2);c.fill();}
  else{c.beginPath();c.ellipse(19,15,7,9,0,0,Math.PI*2);c.fill();}
  c.globalCompositeOperation='destination-out';c.fillStyle='#000';
  const holes=index===1?[[29,4,7],[32,11,8],[32,17,5]]:[[18,2,9],[27,8,11],[29,19,10],[28,25,6]];
  for(const [x,y,r] of holes){c.beginPath();c.arc(x,y,r,0,Math.PI*2);c.fill();}
  c.globalCompositeOperation='source-over';t.refresh();
 }
 return keys;
}
function startDinoMealVisual(scene){
 if(!scene||!player?.active||hiddenAt||isSleeping)return;
 animateAction('eat');stopDinoReunion(scene);scene.petComfortAt=null;
 const keys=bittenAppleTextures(scene);
 const apple=scene.mealApple??=(scene.add.image(player.x,player.y,'apple').setName('dino-meal-apple').setDepth(DINO_FRONT_DEPTH+.24));
 const crumbs=scene.mealCrumbs??=(scene.add.graphics().setName('dino-meal-crumbs').setDepth(DINO_FRONT_DEPTH+.25));
 apple.setTexture(keys[0]).setAlpha(1).setVisible(true);crumbs.clear().setVisible(true);
 scene.mealVisual={since:scene.time.now,keys,inside:homeInside,bites:-1,reduce:!!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches};
 updateDinoMealVisual(scene,scene.time.now,false);
}
function stopDinoMealVisual(scene=sceneRef){
 if(!scene?.mealVisual)return;
 scene.mealVisual=null;scene.mealApple?.setVisible(false);scene.mealCrumbs?.clear().setVisible(false);
 scene.careBeatUntil=0;
 if(specialAnim==='dino-eat'){specialAnim='';specialAnimUntil=0;}
}
function updateDinoMealVisual(scene,time,move){
 const r=scene.mealVisual;if(!r)return;
 if(move||!player?.active||isSleeping||r.inside!==homeInside||scene.scooter){stopDinoMealVisual(scene);return;}
 const elapsed=Math.max(0,time-r.since),step=dinoMealVisualStep(elapsed);
 if(step.done){stopDinoMealVisual(scene);return;}
 const age=rexAgeIds[ageInfo().stage]??0,dx=[39,62,58,56][age],dy=[17,4,-1,2][age];
 const near=petFaceWorld(dx,dy),sinceBite=elapsed-(DINO_MEAL_BITES[step.bites-1]??-300);
 const warmup=r.reduce?0:Math.max(0,1-elapsed/280),scale=player.scaleX;
 const apple=scene.mealApple,g=scene.mealCrumbs;
 if(r.bites!==step.bites){
  r.bites=step.bites;apple.setVisible(step.bites<3);
  if(step.bites>0)playDinoSound('bite','trail',step.bites===3?.79:1);
  if(step.bites<3)apple.setTexture(r.keys[step.bites]);
 }
 if(step.bites<3){
  const size=([29,26,22][step.bites])*Math.min(1.22,scale);
  apple.setPosition(near.x+near.face*(4+warmup*13)*scale,near.y+(warmup*16+3)*scale)
   .setDisplaySize(size,size*.89).setFlipX(near.face>0).setAngle(r.reduce?0:near.face*(8-warmup*15));
 }
 g.clear();
 if(!r.reduce&&step.bites&&sinceBite<255){
  const f=sinceBite/255;
  for(let i=0;i<5;i++){
   const h=Math.sin(f*Math.PI)*(5+i*2);
   g.fillStyle(i%2?0xf9d58b:0xe98d5c,(1-f)*.94);
   g.fillEllipse(near.x+near.face*(1+(i-1)*f*8)*scale,near.y-h+f*10,(2+i%3)*scale,2.4*scale);
  }
 }
}
const DINO_STROKE_MIN_MS=175,DINO_STROKE_MIN_TRAVEL=15;
function dinoTouchOver(rx,ry,scale,extra=0){
 const s=Math.max(.65,Math.min(1.45,scale||1));
 return (rx/(59*s+extra))**2+((ry+4*s)/(53*s+extra))**2<=1;
}
function dinoTouchHand(rx,scale){
 return Math.abs(rx)<11*scale?0:Math.sign(rx);
}
function advanceDinoStroke(track,x,y,time,over=true){
 if(track.cancelled||track.done)return null;
 const elapsed=time-track.start;
 if(!over||elapsed>2200){track.cancelled=true;return null;}
 const hop=Math.hypot(x-track.lastX,y-track.lastY);
 if(hop>=1.8){track.travel+=Math.min(hop,12);track.lastX=x;track.lastY=y;}
 if(elapsed>=DINO_STROKE_MIN_MS&&track.travel>=DINO_STROKE_MIN_TRAVEL&&track.travel<=125){
  track.done=true;return 'stroke';
 }
 if(track.travel>125)track.cancelled=true;
 return null;
}
function dinoTouchRelease(track,x,y,time){
 return !track.done&&!track.cancelled&&time-track.start<=420&&track.travel<11&&Math.hypot(x-track.x,y-track.y)<13;
}
function dinoCanStroke(scene){
 return !!player?.active&&!hiddenAt&&!isSleeping&&!scene.scooter&&!scene.bedWalk&&scene.mapRoute==null&&
  !scene.neighborGame&&!scene.rainMoment&&Date.now()>=(scene.careBeatUntil??0);
}
// Only keep the display awake during player-controlled travel. No system
// setting is changed, and idle pets or a background WebView never hold the screen.
const DINO_SCREEN_IDLE_GRACE=6500;
let dinoScreenLock=null,dinoScreenPending=null,dinoScreenTimer=null;
let dinoScreenUntil=0,dinoScreenNextObserve=0,dinoScreenRetryAfter=0,dinoScreenEpoch=0;
function releaseDinoScreen(){
 dinoScreenEpoch++;dinoScreenUntil=0;dinoScreenNextObserve=0;
 clearTimeout(dinoScreenTimer);dinoScreenTimer=null;
 const lock=dinoScreenLock;dinoScreenLock=null;
 if(lock&&!lock.released)void lock.release().catch(()=>{});
}
function finishDinoScreenIdle(){
 const remaining=dinoScreenUntil-performance.now();
 if(remaining>0&&!document.hidden){dinoScreenTimer=setTimeout(finishDinoScreenIdle,Math.ceil(remaining));return;}
 releaseDinoScreen();
}
function keepDinoScreenDuringTravel(){
 if(!navigator.wakeLock?.request||document.hidden||hiddenAt||!player?.active||isSleeping)return;
 const now=performance.now();dinoScreenUntil=now+DINO_SCREEN_IDLE_GRACE;
 if(dinoScreenTimer===null)dinoScreenTimer=setTimeout(finishDinoScreenIdle,DINO_SCREEN_IDLE_GRACE);
 if(dinoScreenLock?.released)dinoScreenLock=null;
 if(dinoScreenLock||dinoScreenPending||now<dinoScreenRetryAfter)return;
 const epoch=dinoScreenEpoch;
 const pending=async()=>{
  try{
   const lock=await navigator.wakeLock.request('screen');
   if(document.hidden||hiddenAt||epoch!==dinoScreenEpoch||performance.now()>=dinoScreenUntil){
    if(!lock.released)await lock.release();return;
   }
   if(!lock.released){
    dinoScreenLock=lock;
    lock.addEventListener('release',()=>{
     if(dinoScreenLock===lock){dinoScreenLock=null;dinoScreenRetryAfter=performance.now()+2400;}
    },{once:true});
   }
  }catch(_){dinoScreenRetryAfter=performance.now()+15000;}
 };
 dinoScreenPending=pending().finally(()=>{dinoScreenPending=null;});
}
function observeDinoScreenTravel(walking){
 if(!walking||performance.now()<dinoScreenNextObserve)return;
 dinoScreenNextObserve=performance.now()+480;keepDinoScreenDuringTravel();
}
window.addEventListener('pagehide',releaseDinoScreen);
document.addEventListener('visibilitychange',()=>{if(document.hidden)releaseDinoScreen();});
const EDGE_TAP_MS=180;
let edgeSteering=null;
function resetEdgeSteering(){edgeSteering=null;}
function steeringDirection(){
 if(edgeSteering&&(edgeSteering.pointerId!==null||performance.now()<edgeSteering.until))return edgeSteering.direction;
 edgeSteering=null;return touchDirection;
}
function bindEdgeSteering(button,direction){
 if(!button)return;
 let lastPress=-Infinity;
 function prepareSteering(){
  if(!player?.active||hiddenAt||$('#shelterHub')?.hidden===false)return false;
  document.activeElement?.blur?.();
  if(neighborhood){
   closeStreetMailbox();closeSocialHub();
   if($('#plotVisitConfirm')?.hidden===false)closePlotConfirm();
   if(neighborhood.ball)stopStreetBall(neighborhood,true);
  }
  return true;
 }
 button.addEventListener('pointerdown',event=>{
  if((event.pointerType==='mouse'&&event.button!==0)||!prepareSteering())return;
  lastPress=performance.now();
  if(isSleeping&&homeInside)wakeUp();else if(isSleeping)return;
  keepDinoScreenDuringTravel();
  edgeSteering={direction,pointerId:event.pointerId,until:performance.now()+EDGE_TAP_MS};
  try{button.setPointerCapture?.(event.pointerId);}catch(_){}
 });
 button.addEventListener('pointerup',event=>{
  if(edgeSteering?.pointerId===event.pointerId){edgeSteering.pointerId=null;edgeSteering.until=Math.max(edgeSteering.until,performance.now()+92);}
 });
 const cancel=event=>{if(edgeSteering?.pointerId===event.pointerId){edgeSteering.pointerId=null;edgeSteering.until=Math.max(edgeSteering.until,performance.now()+120);}};
 button.addEventListener('pointercancel',cancel);
 button.addEventListener('lostpointercapture',event=>{
  if(edgeSteering?.pointerId===event.pointerId){edgeSteering.pointerId=null;edgeSteering.until=performance.now()+92;}
 });
 // Native clicks from keyboard or assistive technology have no pointer press.
 button.addEventListener('click',event=>{
  if((event.detail===0||performance.now()-lastPress>300)&&prepareSteering()&&!isSleeping)edgeSteering={direction,pointerId:null,until:performance.now()+EDGE_TAP_MS};
 });
}
bindEdgeSteering($('#moveLeft'),-1);bindEdgeSteering($('#moveRight'),1);
bindEdgeSteering($('#roomLeft'),-1);bindEdgeSteering($('#roomRight'),1);
window.addEventListener('blur',resetEdgeSteering);
function queueDinoJump(){
 if(!sceneRef||!player||homeInside||isSleeping||hiddenAt)return;
 sceneRef.jumpBufferedUntil=sceneRef.time.now+135;
}
const TRAIL_PUDDLE_DRY_MS=7*60000;
const TRAIL_PUDDLES=[
 [390,61],[1238,54],[2080,69],[2660,59],[3195,64],[3715,57],[4550,56],[4930,64],
 [5490,58],[5970,68],[6700,72],[7260,65],[7880,59],[8560,55],[9140,69],[9840,72],
 [10475,54],[11170,64],[11650,58],[12290,60],[12990,62],[13530,55]
].map(([x,width],i)=>({x,width,y:GROUND_Y+2+(i%3)*3,seed:i}));
function trailRainWetness(snapshot,now){
 if(!snapshot||!Number.isFinite(now))return 0;
 const {sample}=sharedWeatherAt(snapshot,now);
 if(!sample)return 0;
 if(dinoRainNow(sample))return Math.min(1,.70+(Number(sample.precipitation)||0)*.13);
 if(now>=snapshot.effectiveAt&&dinoRainNow(snapshot.previous)){
  const elapsed=now-snapshot.effectiveAt;
  return Math.max(0,.82*(1-elapsed/TRAIL_PUDDLE_DRY_MS));
 }
 return 0;
}
function trailPuddleAt(x,grounded,wet,puddles=TRAIL_PUDDLES){
 if(!grounded||wet<.14||!Number.isFinite(x))return null;
 return puddles.find(p=>Math.abs(p.x-x)<p.width*wet*.48)??null;
}
function drawTrailPuddles(scene,time){
 const wet=trailRainWetness(sharedWeather,worldWeatherClock());
 scene.trailWet=wet;
 if(homeInside||plotReturn||wet<.14){scene.trailPuddleArt?.setVisible(false);return;}
 const g=scene.trailPuddleArt??=(scene.add.graphics().setName('trail-puddle-art').setDepth(.94));
 g.setVisible(true);
 if(time<(scene.trailPuddlePaintAt??0))return;scene.trailPuddlePaintAt=time+73;
 const cam=scene.cameras.main.worldView,night=worldSceneLight?.isDay===false,raining=dinoRainNow(localWeather);
 g.clear();
 for(const p of TRAIL_PUDDLES){
  if(p.x<cam.left-120||p.x>cam.right+120)continue;
  const w=p.width*(.56+.44*wet),h=(7+p.seed%3*2)*(.62+.38*wet),x=p.x,y=p.y;
  g.fillStyle(0x5c4c3b,.39*wet);g.fillEllipse(x,y+3,w+9,h+5);
  g.fillStyle(night?0x40556b:0x68878c,.79*wet);g.fillEllipse(x,y,w,h);
  g.fillStyle(night?0x637c94:0x99b0af,.65*wet);g.fillEllipse(x-w*.1,y-1,w*.69,h*.57);
  g.fillStyle(night?0x344656:0x537478,.70*wet);g.fillEllipse(x+w*.16,y+1.6,w*.51,h*.38);
  g.lineStyle(1.05,night?0xa2b9c9:0xcfdfd4,.66*wet);g.lineBetween(x-w*.23,y-h*.28,x-w*.04,y-h*.35);
  if(raining)for(let i=0;i<2;i++){
   const k=((time+p.seed*173+i*533)%1160)/1160;
   g.lineStyle(.85,0xe1eee5,(1-k)*.64*wet);
   g.strokeEllipse(x+(i?1:-1)*w*.19,y+(i?.5:-.5),3+k*16,1+k*4.4);
  }
 }
}
function updateTrailPuddleFootstep(scene,dino,time){
 const body=dino.body,p=!homeInside&&!plotReturn&&!isSleeping&&body?trailPuddleAt(dino.x,body.blocked.down,scene.trailWet??0):null;
 if(homeInside||plotReturn){
  scene.trailSplash=null;scene.trailSplashArt?.setVisible(false);return false;
 }
 if(p&&scene.scooter&&Math.abs(body.velocity.x)>37&&time-(scene.trailSplashAt??-Infinity)>280){
  scene.trailSplashAt=time;
  scene.trailSplash={at:time,x:dino.x,y:p.y,dir:Math.sign(body.velocity.x),size:1.13};
 }
 const a=scene.trailSplash,k=a?(time-a.at)/415:1;
 if(k>=1){scene.trailSplash=null;scene.trailSplashArt?.setVisible(false);return !!p;}
 const g=scene.trailSplashArt??=(scene.add.graphics().setName('trail-puddle-splash').setDepth(DINO_FRONT_DEPTH+.19));
 g.clear().setVisible(true);
 g.lineStyle(1.12,0xe0f3ee,(1-k)*.8);g.strokeEllipse(a.x+a.dir*5*k,a.y,6+27*k,2+6*k);
 for(let i=0;i<5;i++){
  const arc=Math.sin(k*Math.PI)*(5+i*2.7)*a.size,dx=(i-2)*5*k+a.dir*8*k;
  g.fillStyle(i%2?0xa1c5c6:0xe9f8eb,.84*(1-k));
  g.fillEllipse(a.x+dx,a.y-arc,(1.9+i%3)*a.size,2.4*a.size);
 }
 return !!p;
}
function makeRiverSplash(scene,x,kind,downSpeed,horizontalSpeed){
 const stone=kind==='wet-stone',lake=kind==='lake-shallows',speed=Math.abs(horizontalSpeed),direction=Math.sign(horizontalSpeed);
 playDinoSound('water','water',lake?.43:stone?.67:.93);
 const intensity=stone?.32:lake?Phaser.Math.Clamp(.37+speed/850,.37,.77):Phaser.Math.Clamp(.52+Math.abs(downSpeed)/700+speed/1400,.48,1);
 const left=lake?LAKE_WATER_LEFT:RIVER_LEFT,right=lake?LAKE_WATER_RIGHT:RIVER_RIGHT;
 const y=(lake?LAKE_SURFACE_Y:RIVER_WATER_Y)+(stone?1:2),fx=scene.add.graphics({x,y}).setName(lake?'lake-footstep':'river-footstep').setDepth(DINO_FRONT_DEPTH+.22);
 const droplets=Array.from({length:stone?3:6},(_,i)=>({
  side:i%2?1:-1,reach:(8+Math.random()*17)*intensity,
  rise:(9+Math.random()*28)*intensity,radius:(.7+Math.random()*1.25)*intensity
 }));
 const paint=t=>{
  fx.clear();
  for(let i=0;i<2;i++){
   const k=t-i*.13;if(k<0)continue;
   const offset=(4+10*direction)*k,r=5+intensity*27*k;
   const w=Math.min(r,Math.max(3,x-left+offset),Math.max(3,right-x-offset));
   fx.lineStyle(i?1:1.55,i?0x9fded6:0xe9f9e1,(1-t)*(stone?.47:.68));
   fx.strokeEllipse(offset,2+i*3,w*2,4+r*.34);
  }
  if(t>.74)return;
  const life=t/.74,arc=4*life*(1-life);
  for(const d of droplets){
   const dx=d.side*d.reach*life+direction*8*life;
   fx.fillStyle(life>.45?0xa9d9cf:0xeaf9ec,(1-life)*.85);
   fx.fillEllipse(dx,1-d.rise*arc,d.radius*2,d.radius*(3.25-life));
  }
 };
 paint(0);
 scene.tweens.addCounter({from:0,to:1,duration:stone?420:550,
  onUpdate:tween=>paint(tween.getValue()),onComplete:()=>fx.destroy()});
}
function updateRiverFootstep(scene,dino,time){
 const body=dino.body,kind=!homeInside&&!isSleeping&&body?riverFootContact(dino.x,body.bottom,body.blocked.down):'';
 if(kind){
  const was=scene.riverContactKind||'';
  const moving=Math.abs(body.velocity.x)>37;
  const elapsed=time-(scene.riverLastSplashAt??-Infinity);
  if((kind!==was&&elapsed>105)||(scene.scooter&&moving&&elapsed>(kind==='water'?285:300))){
   scene.riverLastSplashAt=time;
   makeRiverSplash(scene,dino.x,kind,body.velocity.y,body.velocity.x);
  }
 }
 scene.riverContactKind=kind;
 return kind;
}
function updateLakeFootstep(scene,dino,time){
 const body=dino.body,inWater=!!(!homeInside&&!isSleeping&&body&&lakeFootContact(dino.x,body.bottom));
 if(inWater){
  const elapsed=time-(scene.lakeLastSplashAt??-Infinity),moving=Math.abs(body.velocity.x)>37;
  if((!scene.lakeWasWading&&elapsed>110)||(scene.scooter&&moving&&elapsed>285)){
   scene.lakeLastSplashAt=time;
   makeRiverSplash(scene,dino.x,'lake-shallows',body.velocity.y,body.velocity.x);
  }
 }
 scene.lakeWasWading=inWater;
 return inWater;
}
function makeDinoDust(scene,count,floor){
 for(let i=0;i<count;i++){
  const side=count===1?(player.flipX?1:-1):(i%2?1:-1);
  const dust=scene.add.circle(player.x+side*(12+i*4),floor-3+dinoForegroundY(),3+i%2,0xd4bf99,.58).setDepth(4);
  scene.tweens.add({targets:dust,x:dust.x+side*(14+i*4),y:dust.y-12-i*2,alpha:0,scale:1.85,duration:330+i*35,onComplete:()=>dust.destroy()});
 }
}
function liveFeed(message){
 const el=$('#liveFeed');if(!el)return;
 clearTimeout(liveFeed.timer);el.textContent=String(message||'').slice(0,120);el.hidden=!el.textContent;
 if(!el.hidden)liveFeed.timer=setTimeout(()=>{el.hidden=true;el.textContent='';},5700);
}
function showPetThought(icon){if(!sceneRef||!player?.active)return;const thought=sceneRef.add.text(player.x,player.y-112+dinoForegroundY(),icon,{fontFamily:'system-ui,sans-serif',fontSize:'23px'}).setOrigin(.5).setDepth(16);sceneRef.tweens.add({targets:thought,y:thought.y-25,alpha:0,duration:1150,ease:'Sine.easeOut',onComplete:()=>thought.destroy()});}
function capuAndroidOnline(){return capuSyncMode==='android'&&capuSyncReady&&!capuSyncError;}
function capuOnlineAccount(){return !!window.Telegram?.WebApp?.initData||capuAndroidOnline();}
function apiHeaders(){const init=window.Telegram?.WebApp?.initData;return {'content-type':'application/json','x-telegram-init-data':init||'',...(capuAndroidOnline()?{'x-capurex-client':'android-v1'}:{})};}
function addPetChatMessage(role,content){const log=$('#petChatLog');if(!log)return;const row=document.createElement('div');row.className='pet-chat-message '+(role==='user'?'human':'pet');const who=document.createElement('b'),body=document.createElement('span');who.textContent=role==='user'?'Tú':'🦖 '+petName;body.textContent=String(content||'').slice(0,700);row.append(who,body);log.append(row);log.scrollTop=log.scrollHeight;}
async function loadPetChat(){const log=$('#petChatLog');if(!log||log.dataset.loaded==='1')return;log.innerHTML='<div class="pet-chat-empty">💚 Recuperando vuestra conversación…</div>';try{const r=await fetch('/api/chat/history',{headers:apiHeaders()});if(!r.ok)throw Error('No se pudo recuperar el historial.');const d=await r.json();log.innerHTML='';(d.messages||[]).forEach(m=>addPetChatMessage(m.role,m.content));if(!log.children.length){const empty=document.createElement('div');empty.className='pet-chat-empty';empty.textContent='💚 Aquí empieza vuestra conversación.';log.append(empty);}log.dataset.loaded='1';}catch(e){log.innerHTML='<div class="pet-chat-empty">No se pudo cargar el chat. Ábrelo desde Telegram y vuelve a intentarlo.</div>';}}
async function sendPetChat(){const input=$('#petChatText'),send=$('#petChatSend'),message=input?.value.trim();if(!message||send?.disabled)return;if(!capuOnlineAccount()){toast('Conecta tu cuenta de CapuRex para hablar con tu mascota.');return;}input.value='';send.disabled=true;addPetChatMessage('user',message);const log=$('#petChatLog'),typing=document.createElement('div');typing.className='pet-chat-typing';typing.textContent='🦖 '+petName+' está pensando…';log.append(typing);log.scrollTop=log.scrollHeight;try{const r=await fetch('/api/chat',{method:'POST',headers:apiHeaders(),body:JSON.stringify({message,memory:dinoConversationMemory()})});const d=await r.json();if(!r.ok)throw Error(d.error||'No se pudo enviar el mensaje.');typing.remove();addPetChatMessage('assistant',d.reply||'¡Estoy aquí contigo! 💚');meters.happiness=Math.min(100,meters.happiness+2);refreshMood();saveProgress();}catch(e){typing.remove();addPetChatMessage('assistant','Uy, he perdido un momento la conexión. ¿Me lo repites? 💚');}finally{send.disabled=false;input.focus();}}
function openSocialHub(tab='players',focusTo=''){closePrivateChat();const hub=$('#socialHub');if(!hub)return;closePlazaChat();hub.hidden=false;switchSocialTab(tab);syncTelegramBackButton();if(focusTo)requestAnimationFrame(()=>$('#'+focusTo)?.scrollIntoView?.({block:'start'}));if(tab==='pet'){ $('#petChatName').textContent=petName;loadPetChat();$('#petChatText').focus();}}
function switchSocialTab(tab){document.querySelectorAll('[data-social-tab]').forEach(b=>b.classList.toggle('active',b.dataset.socialTab===tab));$('#socialInboxPanel').hidden=tab!=='inbox';if(tab==='inbox'){loadFriendInbox(true);loadOnlineMeetInbox(true);loadPlotInbox(true);watchVisiblePlotRows();}else resetPlotSeen();$('#petSocialPanel').hidden=tab!=='pet';$('#playersSocialPanel').hidden=tab!=='players';$('#inviteSocialPanel').hidden=tab!=='invite';$('#landSocialPanel').hidden=tab!=='land';if(tab==='land')loadMyPlotNotes();if(tab==='players'){renderPublicWorldEntry();loadFriends();loadOnlinePlayers();loadOnlineMeetInbox(true);$('#returnOwnPublicWorld').hidden=!worldMeetInvite;}if(tab==='invite')prepareDinoInvite();dockSocialGameBar();}

let walletBalance={apples:0,diamonds:0,stars:0},walletFresh=false,seenCareRequests=new Set(),careRequestsInitialized=false;
function pickupStorageKey(){
 if(capuSyncMode==='android')return 'capurex-linked-pilot-pickups-v1';
 const tg=window.Telegram?.WebApp;
 if(!tg?.initData)return '';
 try{const id=String(JSON.parse(new URLSearchParams(tg.initData).get('user')||'null')?.id??tg.initDataUnsafe?.user?.id??'');
  return /^\d{1,20}$/.test(id)?'dinomundo-pickups-v1:'+id:'';
 }catch(_){return '';}
}
const pickupStorage=pickupStorageKey();
let walletRevision=0,walletMigration=null,medalsMigration=null,pickupTimer=null,pickupBusy=false,pickupTries=0,pickupAuthHold=false;
const pickupPending=new Map();
function validPickup(item,key){return typeof key==='string'&&(item==='apples'&&/^apple:\d{1,5}$/.test(key)||item==='diamonds'&&/^gem:\d{1,5}$/.test(key));}
try{const saved=pickupStorage?JSON.parse(localStorage.getItem(pickupStorage)||'[]'):[];if(Array.isArray(saved))for(const e of saved.slice(0,120)){if(validPickup(e?.item,e?.key))pickupPending.set(e.key,{key:e.key,item:e.item});}}catch(_){}
function savePickupQueue(){if(pickupStorage){try{localStorage.setItem(pickupStorage,JSON.stringify([...pickupPending.values()]));}catch(_){}}}
function updateWalletSummary(){
 const el=$('#walletSummary');if(el)el.textContent=(walletFresh?'🎒 🍎 '+walletBalance.apples+'  💎 '+walletBalance.diamonds+'  ⭐ '+walletBalance.stars:'🎒 Inventario online no disponible')+(pickupPending.size?' · '+pickupPending.size+' por sincronizar':'');
}
function prepareOnlineWallet(){
 if(capuAndroidOnline())return Promise.resolve();
 if(walletMigration)return walletMigration;
 walletMigration=fetch('/api/wallet/claim-legacy',{method:'POST',headers:apiHeaders(),signal:globalThis.AbortSignal?.timeout?.(8500),body:JSON.stringify({apples:inventory,diamonds:gems})}).then(r=>{
  if(!r.ok)throw Object.assign(Error('Inventario no disponible'),{status:r.status});return true;
 }).catch(err=>{walletMigration=null;throw err;});
 return walletMigration;
}
function convertLegacyMedals(){
 if(medalsMigration)return medalsMigration;
 if(!legacyMedals||cloudRestorePending||cloudSaveUnverified)return Promise.resolve();
 medalsMigration=socialApi('/api/wallet/convert-medals',{medals:legacyMedals}).then(result=>{
  if(result.converted>0)toast('⭐ '+result.converted.toLocaleString('es-ES')+' medallas convertidas en estrellas del juego.');
 }).catch(err=>{medalsMigration=null;throw err;});
 return medalsMigration;
}
async function loadWallet(){
 if(!capuOnlineAccount())return;
 try{
  if(!capuAndroidOnline()){await prepareOnlineWallet();
   try{await convertLegacyMedals();}catch(_){}}
  const version=walletRevision,r=await fetch('/api/wallet',{headers:apiHeaders(),cache:'no-store',signal:globalThis.AbortSignal?.timeout?.(8500)}),d=await r.json();if(!r.ok)throw Error('Inventario no disponible');
  if(version===walletRevision&&d.wallet){
   walletBalance=d.wallet;walletFresh=true;updateHud();
  }
 }catch(_){}
 updateWalletSummary();
}
function schedulePickupRetry(){
 if(pickupTimer||pickupAuthHold||!pickupPending.size)return;
 const delay=Math.min(30000,1400*2**Math.min(pickupTries++,5));
 pickupTimer=setTimeout(()=>{pickupTimer=null;flushPickupQueue();},delay);
}
async function flushPickupQueue(){
 if(!onlineRegistered||hiddenAt||pickupBusy||pickupAuthHold||!pickupPending.size)return;
 if(pickupTimer){clearTimeout(pickupTimer);pickupTimer=null;}
 pickupBusy=true;
 try{
  await prepareOnlineWallet();
  for(const entry of pickupPending.values()){
   if(hiddenAt)break;
   const r=await fetch('/api/wallet/earn',{method:'POST',headers:apiHeaders(),signal:globalThis.AbortSignal?.timeout?.(8500),body:JSON.stringify(entry)});
   const d=await r.json().catch(()=>({}));
   if(r.status===400||r.status===422){pickupPending.delete(entry.key);savePickupQueue();continue;}
   if(!r.ok||!d.wallet)throw Object.assign(Error('Recogida pendiente'),{status:r.status});
   walletRevision++;walletBalance=d.wallet;walletFresh=true;pickupTries=0;
   pickupPending.delete(entry.key);savePickupQueue();updateHud();updateWalletSummary();
  }
 }catch(err){
  if(err.status===401||err.status===403)pickupAuthHold=true;
  else if(!hiddenAt)schedulePickupRetry();
 }finally{pickupBusy=false;updateWalletSummary();}
}
function earnWallet(item,key){
 if(!capuOnlineAccount()||!validPickup(item,key))return;
 if(!pickupPending.has(key)){pickupPending.set(key,{item,key});savePickupQueue();}
 updateWalletSummary();
 if(!pickupTimer)flushPickupQueue();
}
async function loadCareRequests(){
 const box=$('#careRequests');if(!box)return;
 try{
  const r=await fetch('/api/care/requests',{headers:apiHeaders()});const d=await r.json();if(!r.ok)throw Error(d.error||'No se pudieron cargar las peticiones.');
  box.innerHTML='';
  (d.requests||[]).forEach(q=>{
   if(careRequestsInitialized&&!seenCareRequests.has(String(q.id)))toast('🆘 '+String(q.name||'Una mascota')+' necesita ayuda.');seenCareRequests.add(String(q.id));
   const card=document.createElement('div');card.className='care-card';
   const info=document.createElement('div'),name=document.createElement('b'),desc=document.createElement('small');
   const labels={food:'🍎 Necesita comida',water:'💧 Necesita agua',clean:'🫧 Necesita limpieza',play:'🎾 Necesita compañía'};
   name.textContent='🦕 '+String(q.name||'Mascota').slice(0,18);desc.textContent=labels[q.care_type]||'Necesita ayuda';info.append(name,desc);
   const actions=document.createElement('div');actions.className='care-card-actions';
   const btn=document.createElement('button');btn.textContent='💚 Ayudar (+1 ⭐)';btn.addEventListener('click',()=>helpCare(q,btn));actions.append(btn);card.append(info,actions);box.append(card);
  });
  if(!box.children.length){const empty=document.createElement('div');empty.className='pet-chat-empty';empty.textContent='💚 No hay mascotas pidiendo ayuda ahora mismo.';box.append(empty);}careRequestsInitialized=true;
 }catch(e){box.innerHTML='<div class="pet-chat-empty">No se han podido cargar las peticiones.</div>';}
}
async function requestCare(kind){
 const labels={food:'comida',water:'agua',clean:'limpieza',play:'compañía'};
 try{const r=await fetch('/api/care/request',{method:'POST',headers:apiHeaders(),body:JSON.stringify({kind})});const d=await r.json();if(!r.ok)throw Error(d.error||'No se pudo pedir ayuda.');toast('🆘 '+d.message);loadCareRequests();}
 catch(e){toast(e.message);}
}
async function helpCare(q,button){
 if(button.disabled)return;button.disabled=true;
 try{const r=await fetch('/api/care/help',{method:'POST',headers:apiHeaders(),body:JSON.stringify({request_id:q.id})});const d=await r.json();if(!r.ok)throw Error(d.error||'No se pudo ayudar.');toast('💚 '+d.message);if(d.wallet)walletBalance=d.wallet;loadWallet();loadCareRequests();}
 catch(e){toast(e.message);button.disabled=false;}
}
async function sendGift(friend,item,button){
 if(button.disabled)return;button.disabled=true;
 try{const r=await fetch('/api/gift',{method:'POST',headers:apiHeaders(),body:JSON.stringify({target:friend.id,item,amount:1})});const d=await r.json();if(!r.ok)throw Error(d.error||'No se pudo enviar el regalo.');toast('🎁 '+d.message);if(d.wallet)walletBalance=d.wallet;const el=$('#walletSummary');if(el)el.textContent='🎒 🍎 '+walletBalance.apples+'  💎 '+walletBalance.diamonds+'  ⭐ '+walletBalance.stars;}
 catch(e){toast(e.message);button.disabled=false;}
}
let plazaCurrentPeers={},friendState=new Map(),liveGame=null,liveSelf=null,liveEntryId=null,livePlotLabel='',friendEffectsRunning=false,friendEffectsTimer=null;
const plazaModes={fossils:'🐚 Excavar en pareja',ball:'⚽ Pelota',jumps:'🎾 Saltos por turnos',rhythm:'🐾 Imita el gesto',rps:'✊ Piedra, papel o tijera',ttt:'✕ Tres en raya',muck:'💩 Tirar caca',tease:'😜 Hacer muecas',prank:'🎉 Hacer broma',kiss:'😘 Besito',wave:'👋 Saludar'};
const SOCIAL_GESTURE_MODES=new Set(['muck','tease','prank','kiss','wave']);
const plazaMoves={pass:'⚽ Pasar',jump:'⬆️ Saltar',paw:'🐾 Pata',turn:'🔄 Girar',rock:'✊ Piedra',paper:'✋ Papel',scissors:'✌️ Tijera'};
async function socialApi(path,body){
 const res=await fetch(path,{headers:apiHeaders(),signal:globalThis.AbortSignal?.timeout?.(8500),...(body?{method:'POST',body:JSON.stringify(body)}:{})});
 const data=await res.json().catch(()=>({}));
 if(!res.ok){const error=Error(data.error||'No se pudo completar.');error.status=res.status;throw error;}
 return data;
}
function makeSocialButton(label,run){
 const b=document.createElement('button');b.type='button';b.textContent=label;
 b.onclick=async()=>{if(b.disabled)return;b.disabled=true;try{await run();}catch(e){toast(e.message);}finally{b.disabled=false;}};
 return b;
}
function socialPetLabel(f){
 const avatar=chatPetAvatar(f.sex);return (f.name||'Dino')+(avatar?' '+avatar[0]:'');
}
let lastWhisperHome=null,lastWhisperMove=0,whisperTargetsAt=0,whisperPartner=null;
const whispers=new Map();
let serverWhisperPeers=null,nextWhisperDirectory=0,lastWhisperFrom=null;
const privateDrafts=new Map(),privateUnread=new Map(),privateReadSeen=new Map(),privateReadQueue=new Set();
let privateBlockedPeers=new Map(),privateBlockPending=false,privateBlockRevision=0;
function updatePrivateBlockControl(peer){
 const button=$('#privateBlockToggle'),caption=$('#privateBlockDetail');
 if(!button||!caption)return;
 const valid=/^[a-f0-9]{20}$/.test(peer?.friendId??''),blocked=valid&&privateBlockedPeers.has(peer.uid);
 button.hidden=!valid;button.disabled=!valid||privateBlockPending;
 button.textContent=blocked?'Permitir sus mensajes':'Bloquear sus mensajes';
 button.setAttribute('aria-label',(blocked?'Permitir mensajes de ':'Bloquear mensajes de ')+(peer?.name||'esta mascota'));
 caption.hidden=!blocked;
}
async function togglePrivateBlock(){
 if(privateBlockPending)return;
 const peer=dinoWhisperTargets().find(p=>p.uid===whisperPartner);
 if(!/^[a-f0-9]{20}$/.test(peer?.friendId??''))return;
 const blocked=!privateBlockedPeers.has(peer.uid);
 privateBlockPending=true;privateBlockRevision++;updatePrivateBlockControl(peer);
 try{
  const result=await socialApi('/api/social/private-inbox',{action:'block_messages',target:peer.friendId,blocked});
  if(result.ok!==true||result.blocked!==blocked)throw Error('No se pudo confirmar el cambio.');
  if(blocked)privateBlockedPeers.set(peer.uid,peer);else privateBlockedPeers.delete(peer.uid);
  if(whisperPartner===peer.uid)privateStatus(blocked?'Ya no recibirás mensajes privados de '+peer.name+'.':'Puedes volver a recibir mensajes de '+peer.name+'.');
 }catch(e){if(whisperPartner===peer.uid)privateStatus(e.message);}
 finally{privateBlockRevision++;privateBlockPending=false;syncWhisperTargets(true);refreshPrivateInbox(true);}
}

let privateReadJob=null,privateReadTimer=null,privateUnreadSig='';
function privateInboxGroups(){
 const groups=new Map();
 for(const {from,at} of privateUnread.values()){
  const rec=groups.get(from.uid);
  if(!rec)groups.set(from.uid,{peer:from,count:1,at});
  else{rec.count++;rec.at=Math.max(rec.at,at);}
 }
 return [...groups.values()].sort((a,b)=>b.at-a.at);
}
function privateUnreadLabel(n){return n===1?'1 mensaje sin leer':n+' mensajes sin leer';}
function renderPrivateInboxBadges(){
 updateFriendInboxBell();
 const groups=privateInboxGroups(),box=$('#privateUnreadPeople'),summary=$('#privateUnreadSummary');
 if(!box||!summary)return;
 const label=privateUnread.size?privateUnreadLabel(privateUnread.size):inboxPrimed?'No tienes mensajes privados sin leer.':'Buscando mensajes privados…';
 if(summary.textContent!==label)summary.textContent=label;
 const sig=JSON.stringify(groups.map(g=>[g.peer.uid,socialPetLabel(g.peer),g.count]));
 if(sig===privateUnreadSig)return;
 const focus=box.contains(document.activeElement)?document.activeElement.dataset.privatePeer:null;
 privateUnreadSig=sig;
 box.replaceChildren(...groups.map(({peer,count})=>{
  const button=makeSocialButton(socialPetLabel(peer)+' · '+privateUnreadLabel(count),()=>openPrivateChat(peer.uid));
  button.dataset.privatePeer=peer.uid;return button;
 }));
 if(focus){[...box.children].find(button=>button.dataset.privatePeer===focus)?.focus();}
}
function schedulePrivateRead(delay=260){
 if(privateReadTimer||privateReadJob||!privateReadQueue.size||document.hidden)return;
 privateReadTimer=setTimeout(()=>{
  privateReadTimer=null;if(document.hidden)return;
  const ids=[...privateReadQueue].slice(0,40);
  if(!ids.length)return;
  let retry=false;
  privateReadJob=socialApi('/api/social/private-inbox',{action:'read',ids}).then(data=>{
   if(data.ok!==true)throw Error('No se marcó como leído.');
   for(const id of ids)privateReadQueue.delete(id);
  }).catch(()=>{retry=true;}).finally(()=>{privateReadJob=null;schedulePrivateRead(retry?5000:260);});
 },delay);
}
function markOpenPrivateThread(){
 if(!whisperPartner||document.hidden||$('#privateChatOverlay')?.hidden)return;
 let changed=false;
 for(const [id,event] of privateUnread){
  if(event.from.uid!==whisperPartner)continue;
  privateUnread.delete(id);privateReadSeen.set(id,event.at);privateReadQueue.add(id);changed=true;
 }
 if(changed)renderPrivateInboxBadges();
 schedulePrivateRead();
}
function trackPrivateUnread(m){
 if(!/^[a-f0-9-]{36}$/.test(m.id??'')||!Number.isFinite(m.at))return;
 if(m.read===true){
  privateReadSeen.set(m.id,m.at);privateReadQueue.delete(m.id);privateUnread.delete(m.id);
 }else if(!privateReadSeen.has(m.id))privateUnread.set(m.id,{from:m.from,at:m.at});
}

let inboxFriends=[],inboxPublicSelf=null,inboxLoading=null,nextPrivateInboxAt=0,inboxPrimed=false;
function refreshPrivateInbox(force=false){
 if(!capuOnlineAccount()||document.hidden||!force&&Date.now()<nextPrivateInboxAt)return;
 if(inboxLoading)return inboxLoading;
 nextPrivateInboxAt=Date.now()+4500;
 const cutoff=Date.now()-86400000;
 for(const [id,at] of privateReadSeen)if(at<=cutoff){privateReadSeen.delete(id);privateReadQueue.delete(id);}
 for(const [id,row] of privateUnread)if(row.at<=cutoff)privateUnread.delete(id);
 schedulePrivateRead();
 const blockVersion=privateBlockRevision;
 return inboxLoading=socialApi('/api/social/private-inbox').then(data=>{
  if(!privateBlockPending&&blockVersion===privateBlockRevision&&Array.isArray(data.blocked))privateBlockedPeers=new Map(data.blocked.map(peer=>[peer.uid,peer]));
  if(typeof data.self==='string')inboxPublicSelf=data.self;
  if(Array.isArray(data.peers)){
   inboxFriends=[...new Map(data.peers.map(p=>[p.uid,p])).values()];
  }
  let changed=false,latest=null,arrived=null;
  for(const event of Array.isArray(data.events)?data.events:[]){
   if(event.to?.uid===inboxPublicSelf)latest=event.from?.uid;
   const added=handleWhisperMessage(event,true);
   if(added&&event.to?.uid===inboxPublicSelf&&event.read!==true)arrived=event.from;
   changed=added||changed;
  }
  if(!whisperPartner&&latest)lastWhisperFrom=latest;
  if(!whisperPartner&&arrived&&!$('#privateChatOverlay')?.hidden)chooseWhisperPartner(arrived.uid,arrived);
  if(inboxPrimed&&arrived&&$('#privateChatOverlay')?.hidden){lastWhisperFrom=arrived.uid;toast('🔒 Mensaje privado de '+socialPetLabel(arrived)+'.');}
  inboxPrimed=true;
  renderPrivateInboxBadges();syncWhisperTargets(changed);
 }).catch(()=>{
  if(!liveRosterReady()&&!$('#privateChatOverlay')?.hidden)privateStatus('No se pudo cargar el chat. Reintentando…');
  if(!inboxPrimed&&friendInboxOpen())$('#privateUnreadSummary').textContent='No pude cargar los mensajes. Pulsa Actualizar.';
 }).finally(()=>{inboxLoading=null;});
}
function privateMessageId(){
 if(crypto.randomUUID)return crypto.randomUUID();
 const bytes=crypto.getRandomValues(new Uint8Array(16));
 bytes[6]=bytes[6]&15|64;bytes[8]=bytes[8]&63|128;
 const hex=[...bytes].map(x=>x.toString(16).padStart(2,'0')).join('');
 return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}

setInterval(()=>{if(onlineRegistered&&$('#privateChatOverlay')?.hidden)refreshPrivateInbox();},15000);

function privateStatus(text=''){const node=$('#privateChatStatus');if(node)node.textContent=text;}
function privateDraftText(value){return value.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,180);}
function privateThread(uid,peer){
 if(!uid)return null;
 let draft=privateDrafts.get(uid);
 if(!draft){
  for(const [key,item] of privateDrafts)if(key!==whisperPartner&&!item.raw&&!item.retry&&!item.pending)privateDrafts.delete(key);
  draft={raw:'',rev:0,peer:null,pending:null,retry:null,status:''};
  privateDrafts.set(uid,draft);
 }
 if(peer)draft.peer={uid,name:peer.name,sex:peer.sex,friendId:peer.friendId||draft.peer?.friendId};
 return draft;
}
function chooseWhisperPartner(uid,peer){
 if(uid===whisperPartner)return;
 whisperPartner=uid;privateHistory=null;
 const draft=privateThread(uid,peer);
 $('#privateChatText').value=draft?.raw??'';
 privateStatus(draft?.status??'');
}
function privateReceipt(m){
 if(!m.request)return;
 const delivered=m.type==='pet_whisper';
 for(const [uid,draft] of privateDrafts){
  const retry=draft.retry;
  if(retry?.id!==m.request)continue;
  if(delivered&&(m.to?.uid!==uid||privateDraftText(m.text)!==retry.text))return;
  if(!delivered&&draft.pending?.id!==m.request)return;
  clearTimeout(draft.pending?.timer);draft.pending=null;
  if(delivered){
   if(draft.rev===retry.rev&&privateDraftText(draft.raw)===retry.text){
    draft.raw='';
    if(uid===whisperPartner)$('#privateChatText').value='';
   }
   draft.retry=null;
  }
  draft.status=delivered?'Enviado':m.notice||'No se pudo enviar. El borrador sigue aquí.';
  if(uid===whisperPartner)privateStatus(draft.status);
  syncWhisperTargets(true);return;
 }
}
function sendPrivateText(){
 const peer=dinoWhisperTargets().find(p=>p.uid===whisperPartner&&!p.readOnly);
 if(!peer)return;
 const draft=privateThread(peer.uid,peer),text=privateDraftText(draft.raw);
 if(!text||draft.pending)return;
 if(navigator.onLine===false){
  draft.status='Sin internet. El borrador sigue aquí; pulsa Enviar al reconectar.';privateStatus(draft.status);return;
 }
 const id=draft.retry?.text===text?draft.retry.id:privateMessageId();
 draft.retry={text,id,rev:draft.rev};
 const asFriend=!!(peer.friend||peer.door||friendState.get(peer.friendId)?.friend==='friends');
 const canSave=/^[a-f0-9]{20}$/.test(peer.friendId??'');
 const pending={id,direct:canSave,timer:setTimeout(()=>fail('No se confirmó. Puedes reenviar el borrador.'),11000)};
 function fail(notice){if(draft.pending===pending)privateReceipt({request:id,notice});}
 const sendNear=()=>{
  if(draft.pending!==pending)return;
  pending.direct=false;
  if(!sendPlazaGame({type:'pet_whisper_send',target:peer.uid,text,request:id}))fail('La otra mascota no está disponible en directo. Tu borrador sigue aquí.');
 };
 draft.pending=pending;
 draft.status='Enviando…';privateStatus(draft.status);syncWhisperTargets(true);
 if(!canSave){sendNear();return;}
 // Use the acknowledged persistent inbox first, even if online presence
 // arrived before the friends list. Only nearby non-friends use the socket.
 socialApi('/api/social/private-inbox',{target:peer.friendId,text,request:id}).then(data=>{
  if(data.self)inboxPublicSelf=data.self;
  if(data.event?.request===id)handleWhisperMessage(data.event);
  else fail('No se confirmó. Tu borrador sigue aquí.');
 }).catch(e=>{
  if(!asFriend&&e.status===403&&e.message.startsWith('Solo puedes escribir a amistades')){sendNear();return;}
  fail(navigator.onLine===false?'Sin internet. El borrador sigue aquí; pulsa Enviar al reconectar.':e.status?e.message+' Tu borrador sigue aquí.':'No se confirmó el envío. El borrador sigue aquí.');
 });
}
function dinoWhisperTargets(){
 const byId=new Map(),inPlot=!!plotReturn&&liveRoom.startsWith('plot:');
 if(liveRosterReady()&&player&&(inPlot||liveRoom===WORLD_LIVE_REQUEST)){
  if(serverWhisperPeers)for(const p of serverWhisperPeers)byId.set(p.uid,p);
  else{
   const myZone=activeMapZone(player.x),now=performance.now();
   if(homeInside)for(const p of shelterPeers.values())byId.set(p.uid,p);
   for(const p of Object.values(livePeers)){
    const nearby=!homeInside&&publicPeerOnTrail(p,liveMapSeen.get(String(p.uid)),now)&&(inPlot||activeMapZone(p.x/100*WORLD_W)===myZone);
    const friend=!inPlot&&friendState.get(p.friendId)?.friend==='friends';
    if(String(p.uid)!==String(liveSelf)&&(nearby||friend)&&!byId.has(p.uid))byId.set(p.uid,p);
   }
  }
 }
 for(const p of inboxFriends)byId.set(p.uid,{...byId.get(p.uid),...p});
 const self=inboxPublicSelf||liveSelf;
 for(const [uid,events] of whispers){
  if(byId.has(uid)||!events.length)continue;
  const e=events[events.length-1],peer=e.from.uid===self?e.to:e.from;
  byId.set(uid,{...peer,readOnly:true});
 }
 for(const item of privateUnread.values())if(!byId.has(item.from.uid))byId.set(item.from.uid,{...item.from,readOnly:true});
 for(const [uid,peer] of privateBlockedPeers){
  const live=byId.get(uid);byId.set(uid,live?{...peer,...live}:{...peer,readOnly:true});
 }
 for(const [uid,draft] of privateDrafts)if(draft.raw&&draft.peer&&!byId.has(uid))byId.set(uid,{...draft.peer,readOnly:true});
 return [...byId.values()];
}
let privateHistory=null;
function privateHistoryControls(){
 const log=$('#privateChatLog');
 if(!log||$('#privateHistoryMore'))return;
 const row=document.createElement('div'),button=document.createElement('button'),status=document.createElement('small');
 row.id='privateHistoryControls';row.className='private-block-row';row.hidden=true;
 button.id='privateHistoryMore';button.type='button';button.setAttribute('aria-controls','privateChatLog');
 button.addEventListener('click',()=>loadPrivateHistory(privateHistory,!!privateHistory?.loaded));
 status.id='privateHistoryStatus';status.className='country-chat-status';status.setAttribute('role','status');
 row.append(button,status);log.before(row);
}
function renderPrivateHistoryControls(){
 privateHistoryControls();
 const row=$('#privateHistoryControls'),button=$('#privateHistoryMore'),status=$('#privateHistoryStatus'),thread=privateHistory;
 if(!row)return;
 row.hidden=!thread||!(thread.pending||thread.error||thread.next);row.style.display=row.hidden?'none':'';
 button.hidden=!thread||!(thread.next||thread.error);
 button.disabled=!!thread?.pending;
 button.textContent=thread?.error?'Reintentar historial':'Ver mensajes anteriores';
 status.textContent=thread?.pending?'Cargando historial…':thread?.error?'No se pudo cargar el historial.':'';
}
function syncPrivateHistory(){
 const uid=whisperPartner,peer=uid&&dinoWhisperTargets().find(p=>p.uid===uid);
 if(!peer?.friendId||!/^[a-f0-9]{20}$/.test(peer.friendId))return;
 if(privateHistory?.uid===uid)return;
 privateHistory={uid,target:peer.friendId,events:new Map(),next:null,loaded:false,pending:false,error:false};
 loadPrivateHistory(privateHistory);
}
async function loadPrivateHistory(thread,older=false){
 if(!thread||thread!==privateHistory||thread.pending||older&&!thread.next)return;
 thread.pending=true;thread.error=false;renderPrivateHistoryControls();
 const params=new URLSearchParams({thread:thread.target});
 if(older){params.set('before',thread.next.at);params.set('beforeId',thread.next.id);}
 try{
  const data=await socialApi('/api/social/private-inbox?'+params);
  if(thread!==privateHistory||thread.uid!==whisperPartner)return;
  if(!Array.isArray(data.events)||typeof data.self!=='string')throw Error('Historial no válido.');
  for(const event of data.events){
   const from=event.from?.uid,to=event.to?.uid;
   if(!((from===data.self&&to===thread.uid)||(to===data.self&&from===thread.uid)))continue;
   thread.events.set(event.id,event);
   if(to===data.self)trackPrivateUnread(event);
  }
  if(!older)thread.latest=data.events.at(-1)??null;
  thread.next=data.next||null;thread.loaded=true;
  renderWhisperChat(older?'prepend':'bottom');
 }catch(_){thread.error=true;}
 finally{thread.pending=false;if(thread===privateHistory)renderPrivateHistoryControls();}
}
function comparePrivateHistory(a,b){return a.at-b.at||(a.id<b.id?-1:a.id>b.id?1:0);}
function renderWhisperChat(scroll='keep'){
 const log=$('#privateChatLog');if(!log)return;
 const top=log.scrollTop,height=log.scrollHeight,atBottom=height-top-log.clientHeight<24;
 const cutoff=Date.now()-86400000,thread=privateHistory?.uid===whisperPartner?privateHistory:null;
 if(thread)for(const [id,event] of thread.events)if(event.at<=cutoff)thread.events.delete(id);
 const recent=whispers.get(whisperPartner)||[],events=new Map(thread?.events);
 for(const event of recent)events.set(event.id,event);
 log.replaceChildren();
 for(const event of [...events.values()].filter(e=>e.at>cutoff).sort(comparePrivateHistory)){
  const line=document.createElement('div'),name=document.createElement('b'),body=document.createElement('span');
  line.className='chat-line';name.textContent=socialPetLabel(event.from);body.textContent=': '+event.text;
  line.append(name,body);log.append(line);
 }
 log.scrollTop=scroll==='prepend'?top+log.scrollHeight-height:scroll==='bottom'||atBottom?log.scrollHeight:top;
 renderPrivateHistoryControls();markOpenPrivateThread();
}
function syncWhisperTargets(force=false){
 const panel=$('#privateChatOverlay'),picker=$('#privateChatTarget');
 const now=performance.now();
 if(!panel||panel.hidden||!picker||(!force&&now<whisperTargetsAt))return;
 whisperTargetsAt=now+650;
 if(liveRosterReady()&&now>=nextWhisperDirectory){nextWhisperDirectory=now+2500;sendPlazaGame({type:'pet_whisper_directory'});}
 refreshPrivateInbox();
 const targets=dinoWhisperTargets(),ids=targets.map(x=>x.uid);
 const prior=whisperPartner;
 if(whisperPartner===null){const uid=ids.includes(lastWhisperFrom)?lastWhisperFrom:ids.length===1?ids[0]:null;if(uid)chooseWhisperPartner(uid,targets.find(p=>p.uid===uid));}
 const available=targets.some(p=>p.uid===whisperPartner&&!p.readOnly),selected=ids.includes(whisperPartner);
 syncPrivateHistory();
 if(force||prior!==whisperPartner)renderWhisperChat(prior!==whisperPartner?'bottom':'keep');
 const unreadByPeer=new Map(privateInboxGroups().map(g=>[g.peer.uid,g.count]));
 const signature=JSON.stringify(targets.map(p=>[p.uid,!!p.readOnly,!!privateDrafts.get(p.uid)?.raw,socialPetLabel(p),unreadByPeer.get(p.uid)||0,privateBlockedPeers.has(p.uid)]))+(!selected&&whisperPartner?'|'+whisperPartner:'');
 if(force||picker.dataset.ids!==signature){
  picker.dataset.ids=signature;picker.replaceChildren();
  const empty=document.createElement('option');empty.textContent=targets.length?'Elige una mascota…':'No hay conversaciones ni mascotas disponibles';empty.value='';picker.append(empty);
  for(const peer of targets){const o=document.createElement('option');o.value=peer.uid;o.textContent=socialPetLabel(peer)+(unreadByPeer.has(peer.uid)?' · '+unreadByPeer.get(peer.uid)+' sin leer':'')+(privateDrafts.get(peer.uid)?.raw?' · borrador':'')+(privateBlockedPeers.has(peer.uid)?' · bloqueada':'');picker.append(o);}
  if(whisperPartner&&!selected){const o=document.createElement('option');o.value=whisperPartner;o.textContent='Contacto no disponible ahora';picker.append(o);}
 }
 picker.value=whisperPartner||'';picker.disabled=!targets.length;
 updatePrivateBlockControl(targets.find(p=>p.uid===whisperPartner));
 const draft=privateDrafts.get(whisperPartner),hint=$('#privateDraftHint');
 if(hint)hint.hidden=available||!draft?.raw;
 $('#privateChatText').disabled=!available;$('#privateChatSend').disabled=!available||!!draft?.pending||!privateDraftText(draft?.raw??'');
 $('#privateZone').textContent=homeInside?dinoShelterCaption():plotReturn?'Tierra':player?activeMapZone(player.x):'Zona';
}
function openPrivateChat(preferred=null){
 if(!player||!capuOnlineAccount()){toast('🌿 Conecta tu cuenta de CapuRex para hablar en privado.');return;}
 closeSocialHub();closePlazaChat();
 const panel=$('#privateChatOverlay');showDinoChat(panel);
 if(typeof preferred==='string'||whisperPartner===null&&lastWhisperFrom){const uid=typeof preferred==='string'?preferred:lastWhisperFrom;chooseWhisperPartner(uid,dinoWhisperTargets().find(p=>p.uid===uid));}
 privateStatus(privateDrafts.get(whisperPartner)?.status??'');nextWhisperDirectory=0;refreshPrivateInbox(true);
 if(!liveRosterReady())connectLive(liveRoom);
 if(liveRoom===WORLD_LIVE_REQUEST)loadFriends().then(()=>syncWhisperTargets(true));
 syncWhisperTargets(true);syncTelegramBackButton();
}
function closePrivateChat(){
 const p=$('#privateChatOverlay');if(!p||p.hidden)return;hideDinoChat(p);syncTelegramBackButton();
}
function handleWhisperMessage(m,silent=false){
 if(m.type==='pet_whisper_directory'){if(Array.isArray(m.peers))serverWhisperPeers=m.peers;syncWhisperTargets(true);return;}
 if(m.type==='pet_whisper_notice'){privateReceipt(m);return;}
 const self=inboxPublicSelf||liveSelf;
 if(m.type!=='pet_whisper'||typeof m.text!=='string'||!m.from?.uid||!m.to?.uid||![m.from.uid,m.to.uid].includes(self))return false;
 if(m.from.uid===self)privateReceipt(m);
 else trackPrivateUnread(m);
 const other=m.from.uid===self?m.to:m.from;
 if(privateHistory?.uid===other.uid&&(!silent||privateHistory.loaded&&(!privateHistory.latest||comparePrivateHistory(m,privateHistory.latest)>0)))privateHistory.events.set(m.id,m);
 if(!whispers.has(other.uid)&&whispers.size>=120)whispers.delete(whispers.keys().next().value);
 const messages=whispers.get(other.uid)||[];
 if(messages.some(item=>item.id===m.id))return false;
 messages.push(m);messages.sort(comparePrivateHistory);whispers.set(other.uid,messages.slice(-30));
 if(silent)return true;
 if(whisperPartner===other.uid&&!$('#privateChatOverlay')?.hidden)renderWhisperChat();
 else if(m.from.uid!==self){lastWhisperFrom=other.uid;toast('🔒 Mensaje privado de '+socialPetLabel(other)+'.');}
 if(m.from.uid!==self){renderPrivateInboxBadges();syncWhisperTargets();}
}
function socialGamePanelOpen(){
 return $('#socialHub')?.hidden===false && $('#playersSocialPanel')?.hidden===false;
}
function dockSocialGameBar(){
 const bar=$('#liveGameBar'),hub=$('#socialHub'),panel=$('#socialGamesArea');
 if(!bar||!hub||!panel)return;
 const dock=hub.hidden===false&&!isCoopFossilOpen()&&!isTttBoardOpen();
 if(dock){
  if(!dockSocialGameBar.anchor){dockSocialGameBar.anchor=document.createComment('liveGameBar');bar.before(dockSocialGameBar.anchor);}
  if(socialGamePanelOpen()){if(bar.parentElement!==panel)panel.insertBefore(bar,$('#plazaPlayers'));}
  else if(bar.parentElement!==hub)hub.querySelector('.social-head').after(bar);
  bar.classList.add('in-social-menu');
 }else if(dockSocialGameBar.anchor){
  dockSocialGameBar.anchor.after(bar);
  bar.classList.remove('in-social-menu');
 }
}
function socialGameFeedback(message,kind=''){
 if(!message)return;
 const panel=$('#socialGamesArea');
 if(!panel||!socialGamePanelOpen()){toast(message);return;}
 let status=$('#socialGameFeedback');
 if(!status){
  status=document.createElement('p');status.id='socialGameFeedback';status.setAttribute('role','status');
  panel.insertBefore(status,$('#plazaPlayers'));
 }
 status.dataset.effect=kind;
 status.textContent=message;
}
function sendPlazaGame(packet){
 if(liveSocket?.readyState!==1){socialGameFeedback('🌐 Conéctate para jugar en directo.');return false;}
 try{liveSocket.send(JSON.stringify(packet));return true;}
 catch(_){socialGameFeedback('Se perdió la conexión. Vuelve a intentarlo.');return false;}
}
function inviteRosterPet(uid,mode){
 if(liveGame?.local){socialGameFeedback('Cierra primero tu partida individual.');return false;}
 const peer=liveRosterReady()&&livePeers[uid];
 if(!peer||String(uid)===String(liveSelf)){socialGameFeedback('Esa mascota ya no está en esta sala.');return false;}
 if(mode==='fossils'&&(!canInviteCoopFossils()||!nearbyCoopFossilPeer(uid))){socialGameFeedback('🐚 Reuníos los dos en la excavación del Cañón Rojo.');return false;}
 if((mode==='ball'||mode==='jumps'||SOCIAL_GESTURE_MODES.has(mode))&&(homeInside?!shelterPeers.has(String(uid)):(!livePeerVisible(peer,String(uid),performance.now())||!player||Math.abs(player.x-livePeerSceneX(peer))>448))){
  socialGameFeedback('Acércate a '+socialPetLabel(peer)+' en el mapa para jugar.');return false;
 }
 if(!sendPlazaGame({type:'pet_game_invite',target:String(uid),mode}))return false;
 closeSocialHub();toggleMobileActions(false);document.activeElement?.blur?.();
 socialGameFeedback(mode==='ball'?'⚽ Lanzando la pelota…':SOCIAL_GESTURE_MODES.has(mode)?'Enviando gesto…':'Preparando el juego con '+socialPetLabel(peer)+'…');
 return true;
}
function nearbySocialPets(){
 if(liveRoom!==WORLD_LIVE_REQUEST||!liveRosterReady()||!player?.active)return [];
 if(homeInside)return [...shelterPeers.values()].filter(p=>Math.abs(p.x/100*WORLD_W-player.x)<=440).sort((a,b)=>Math.abs(a.x/100*WORLD_W-player.x)-Math.abs(b.x/100*WORLD_W-player.x));
 const now=performance.now();
 return Object.values(livePeers).filter(p=>String(p.uid)!==String(liveSelf)&&livePeerVisible(p,String(p.uid),now))
  .map(p=>({p,d:Math.abs(player.x-livePeerSceneX(p))})).filter(({d})=>d<=440)
  .sort((a,b)=>a.d-b.d).map(({p})=>p);
}
function startSocialOrNeighborGame(mode){
 if(!player?.active||!sceneRef)return;
 const action=mode==='ball'?'pass':mode==='jumps'?'jump':null;
 if(action&&liveGame?.mode===mode&&liveGame.type==='pet_game_state'){
  if(liveGame.actions?.includes(action))return sendPlazaGame({type:'pet_game_move',id:liveGame.id,stage:liveGame.stage,action});
  socialGameFeedback(liveGame.paused?'⏸ La partida está en pausa.':mode==='ball'?'⚽ La pelota está con '+liveGame.other+'.':'🎾 Ahora salta '+liveGame.other+'.');return;
 }
 if(isSleeping&&mode!=='wave')wakeUp();
 const nearest=nearbySocialPets()[0];
 if(nearest&&!isSleeping){plazaCurrentPeers.selected=String(nearest.uid);return inviteRosterPet(nearest.uid,mode);}
 const street=neighborhood?streetNearbyHouse():null;
 if(street?.local){
  if(mode==='ball'){playStreetBall();return;}
  if(mode==='wave'){void sendStreetAction('greet');return;}
  if(mode==='jumps'||mode==='muck'||mode==='tease'){
   stopStreetBall(neighborhood);if(startNeighborGame(mode==='jumps'?'play':mode,street))return;
  }
 }
 if(mode==='ball'){socialTrick('ball');return;}
 if(mode==='jumps'){performAction('play');return;}
 if((mode==='muck'||mode==='tease')&&!homeInside&&!plotReturn){
  const n=closestGameNeighbor(npcs,player.x,185);
  if(n&&sceneRef.time.now>=(n.noPrankUntil??0)&&startNeighborGame(mode,n))return;
 }
 showLiveGameEffect({mode,from:liveSelf,to:liveSelf,action:mode},true);
 if(mode==='wave'&&!homeInside&&!plotReturn){
  const n=closestGameNeighbor(npcs,player.x,125);
  if(n&&speakNeighbor(n,'greet')&&sceneRef.time.now>=(n.nextReward??0)){
   n.nextReward=sceneRef.time.now+24000;meters.happiness=Math.min(100,meters.happiness+10);
   progressDaily('greet',{npc:n.name.toLowerCase()});updateHud();saveProgress();
  }
 }
 const labels={wave:'👋 '+petName+' saluda.',kiss:'😘 '+petName+' manda un besito.',prank:'🎉 ¡Broma de confeti!',tease:'😜 '+petName+' hace una mueca.',muck:'💩 ¡Caca al aire!'};
 if(labels[mode])toast(labels[mode]);
}
function canInviteCoopFossils(){
 return liveRoom===WORLD_LIVE_REQUEST&&!!liveSelf&&liveSocket?.readyState===1&&!homeInside&&!plotReturn&&!!player?.active&&insideFossilSite(player.x);
}
function nearbyCoopFossilPeer(uid){
 const p=livePeers[uid];return publicPeerOnTrail(p,liveMapSeen.get(String(uid)),performance.now())&&insideFossilSite(p.x/100*WORLD_W);
}
function closeFossilPartners(backToDig=false){
 const panel=$('#fossilPartners');if(!panel||panel.hidden)return;
 panel.hidden=true;renderFossilPartners.next=0;
 if(backToDig&&canSearchFossils(sceneRef))openFossils(sceneRef);
 else if(backToDig)$('#zone')?.focus();
 syncTelegramBackButton();
}
function renderFossilPartners(force=false){
 const panel=$('#fossilPartners'),list=$('#fossilPartnerList');if(!list||panel?.hidden!==false)return;
 const now=performance.now();
 if(!force&&now<(renderFossilPartners.next??0))return;renderFossilPartners.next=now+350;
 const online=canInviteCoopFossils();
 const peers=online?Object.values(livePeers).filter(p=>p.uid!==liveSelf&&nearbyCoopFossilPeer(p.uid)).sort((a,b)=>String(a.name??'').localeCompare(String(b.name??''),'es')):[];
 const label=online?(peers.length?'Elige con quién excavar. Puede unirse al cepillado o seguir su camino.':'Aún no hay otra mascota en la excavación.'):'Necesitas estar en la excavación y en tu mundo online.';
 const status=$('#fossilPartnersStatus');if(status.textContent!==label)status.textContent=label;
 const signature=JSON.stringify(peers.map(p=>[p.uid,socialPetLabel(p)]));if(list.dataset.signature===signature)return;
 const focus=list.contains(document.activeElement)?document.activeElement.dataset.inviteFossil:null;
 list.dataset.signature=signature;list.replaceChildren();
 for(const p of peers){
  const button=makeSocialButton('Excavar con '+socialPetLabel(p),()=>{
   if(!canInviteCoopFossils()||!nearbyCoopFossilPeer(p.uid)){renderFossilPartners(true);return;}
   if(sendPlazaGame({type:'pet_game_invite',target:p.uid,mode:'fossils'}))closeFossilPartners();
  });
  button.dataset.inviteFossil=p.uid;list.append(button);if(p.uid===focus)button.focus();
 }
 if(focus&&!peers.some(p=>p.uid===focus))$('#closeFossilPartners')?.focus();
}
function openFossilPartners(){
 if(!canInviteCoopFossils())return;
 if(isWaitingFossilInvite()){toast('🐚 Ya hay una invitación en espera. Puedes cancelarla desde el aviso.');return;}
 const panel=$('#fossilPartners');if(!panel)return;
 closeFossilDig(false);autoWalkDirection=0;autoWalkUntil=0;touchDirection=0;resetEdgeSteering();
 player.setVelocityX(0).setAccelerationX(0);
 panel.hidden=false;renderFossilPartners(true);$('#closeFossilPartners')?.focus();syncTelegramBackButton();
}
function isWaitingFossilInvite(game=liveGame){return game?.mode==='fossils'&&game.type==='pet_game_waiting';}
let fossilOpenedGameId=null;
function isCoopFossilOpen(game=liveGame){
 return game?.mode==='fossils'&&(!game.suggested||fossilOpenedGameId===game.id)&&(game.type==='pet_game_state'||game.type==='pet_game_result');
}
function renderCoopFossilBoard(controls,game){
 const grid=document.createElement('div');grid.className='fossil-tiles';grid.setAttribute('role','group');grid.setAttribute('aria-label','Excavación compartida');
 const tiles=Array.isArray(game.tiles)?game.tiles.slice(0,6):[];
 for(const [i,tile] of tiles.entries()){
  const b=document.createElement('button');b.type='button';b.dataset.coopTile=i;
  const brushed=Math.max(0,Math.min(2,Number(tile?.brushed)||0)),kind=brushed===2&&Object.hasOwn(FOSSIL_SHAPES,tile?.kind)?tile.kind:null;
  b.dataset.brushed=brushed;b.dataset.found=String(!!kind);
  const action='brush-'+i,enabled=brushed<2&&game.actions?.includes(action)===true;
  b.setAttribute('aria-disabled',String(!enabled));
  b.setAttribute('aria-label','Piedra '+(i+1)+(kind?' · '+FOSSIL_SHAPES[kind].name:brushed===2?' · sin fósil':brushed?' · medio cepillada':' · con polvo'));
  if(kind)b.append(fossilTileArt(kind));else b.textContent=brushed===2?'·':brushed?'⋰':'· · ·';
  b.addEventListener('click',()=>{if(enabled&&liveGame===game)sendPlazaGame({type:'pet_game_move',id:game.id,stage:game.stage,action});});
  grid.append(b);
 }
 controls.append(grid);
}
let cancelGameOnReconnect=null,tttOpenedGameId=null;
function canResumeLiveGame(game){return !game?.local&&game?.type==='pet_game_state'&&['ball','fossils','rps','ttt','rhythm','jumps'].includes(game.mode);}
function isRpsPanel(game=liveGame){return game?.mode==='rps'&&['pet_game_state','pet_game_result'].includes(game.type);}
function isCoopStepsPanel(game=liveGame){return (game?.mode==='rhythm'||game?.mode==='jumps')&&['pet_game_state','pet_game_result'].includes(game.type);}
function exitRoundPanel(game=liveGame){
 if(!isRpsPanel(game)&&!isCoopStepsPanel(game))return;
 if(game.type==='pet_game_state'){
  if(!liveRosterReady())cancelGameOnReconnect=game.id;
  else sendPlazaGame({type:'pet_game_cancel',id:game.id});
 }
 setLiveGame(null);
}
function makeRpsRoundRow(round,name){
 const row=document.createElement('li'),lead=document.createElement('b'),choices=document.createElement('span');
 const result=round.winner==='you'?'Ganaste':round.winner==='other'?'Ganó '+name:'Empate';
 row.dataset.rpsRound=String(round.round);row.dataset.rpsWinner=round.winner;
 lead.textContent='Ronda '+round.round+' · '+result;
 choices.textContent='Tú: '+plazaMoves[round.you]+' · '+name+': '+plazaMoves[round.other];
 row.append(lead,choices);return row;
}
function renderRpsRounds(parent,game,openHistory){
 const rounds=(game.rounds??[]).filter(r=>r?.round>=1&&r.round<=3&&['rock','paper','scissors'].includes(r.you)&&['rock','paper','scissors'].includes(r.other));
 if(!rounds.length)return;
 const name=game.other||'Rival',list=document.createElement('ul');list.className='rps-rounds';list.setAttribute('aria-label','Rondas resueltas');
 const current=game.type==='pet_game_result'?rounds:rounds.slice(-1);
 current.forEach(r=>list.append(makeRpsRoundRow(r,name)));
 parent.append(list);
 if(game.type==='pet_game_result'||rounds.length<2)return;
 const detail=document.createElement('details'),summary=document.createElement('summary'),older=document.createElement('ul');
 detail.className='rps-history';detail.open=openHistory;summary.textContent='Rondas anteriores';older.className='rps-rounds';
 rounds.slice(0,-1).forEach(r=>older.append(makeRpsRoundRow(r,name)));
 detail.append(summary,older);parent.append(detail);
}
function isTttBoardOpen(game=liveGame){
 return game?.mode==='ttt'&&(!game.suggested||tttOpenedGameId===game.id)&&['pet_game_state','pet_game_result'].includes(game.type);
}
const DINO_SOLO_TTT_LINES=[[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
let soloTttSerial=0,soloTttTimer=null;
function soloTttWinningLine(cells,mark){return DINO_SOLO_TTT_LINES.find(line=>line.every(i=>cells[i]===mark))??null;}
function chooseSoloTttCell(cells,rng=Math.random){
 const empty=cells.map((mark,i)=>mark===null?i:-1).filter(i=>i>=0);
 if(!empty.length)return null;
 for(const mark of ['O','X']){
  const tactical=empty.find(i=>{
   const probe=cells.slice();probe[i]=mark;return !!soloTttWinningLine(probe,mark);
  });
  if(tactical!=null)return tactical;
 }
 if(cells[4]===null&&rng()<.65)return 4;
 const corners=empty.filter(i=>i%2===0&&i!==4),preferred=corners.length&&rng()<.75?corners:empty;
 return preferred[Math.floor(rng()*preferred.length)]??preferred[0];
}
function startSoloTtt(other=null){
 if(!player?.active||!sceneRef)return;
 if(liveGame&&!liveGame.local&&liveGame.type!=='pet_game_result'){socialGameFeedback('Cierra primero la partida online.');return;}
 if(liveGame?.local&&liveGame.type==='pet_game_state'){closeSocialHub();return;}
 other??=(!homeInside&&!plotReturn?closestGameNeighbor(npcs,player.x,250)?.name:null)||'Pipo';
 closeSocialHub();
 setLiveGame({id:'solo-ttt-'+ ++soloTttSerial,mode:'ttt',local:true,other,mark:'X',type:'pet_game_state',stage:0,cells:Array(9).fill(null),notice:'Tu turno. Coloca una X.',actions:Array.from({length:9},(_,i)=>'cell-'+i)});
}
function playSoloTtt(game,index,mark='X'){
 if(liveGame!==game||!game.local||game.type!=='pet_game_state'||game.cells[index]!==null||mark!==(game.stage%2?'O':'X'))return;
 const cells=game.cells.slice();cells[index]=mark;
 const line=soloTttWinningLine(cells,mark),stage=game.stage+1;
 if(line||stage===9){
  const notice=!line?'¡Empate!':mark==='X'?'¡Tres en raya! Has ganado.':'¡Buena partida! Ganó '+game.other+'.';
  setLiveGame({...game,type:'pet_game_result',notice,cells,line:line??[],stage,actions:[]});
  meters.happiness=Math.min(100,meters.happiness+6);rememberPetCare('play');showPetThought('💚');updateHud();saveProgress();
  return;
 }
 const next={...game,cells,stage,notice:mark==='X'?game.other+' está pensando…':'Tu turno. Coloca una X.',
  actions:mark==='X'?[]:cells.flatMap((item,i)=>item===null?['cell-'+i]:[])};
 setLiveGame(next);
 if(mark==='X')soloTttTimer=setTimeout(()=>{
  soloTttTimer=null;if(liveGame!==next)return;
  const cell=chooseSoloTttCell(next.cells);if(cell!=null)playSoloTtt(next,cell,'O');
 },520);
}
function exitTttBoard(game=liveGame){
 if(!game||game.mode!=='ttt')return;
 if(game.type==='pet_game_state'&&!game.local){
  if(!liveRosterReady())cancelGameOnReconnect=game.id;
  else sendPlazaGame({type:'pet_game_cancel',id:game.id});
 }
 setLiveGame(null);
}
function renderTttBoard(controls,game){
 const grid=document.createElement('div');grid.className='dino-ttt-grid';
 grid.setAttribute('role','group');grid.setAttribute('aria-label','Tablero de tres en raya');
 let sent=false;
 for(let i=0;i<9;i++){
  const mark=game.cells?.[i],action='cell-'+i,canPlay=game.actions?.includes(action),cell=document.createElement('button');
  cell.type='button';cell.dataset.tttCell=String(i);cell.dataset.mark=mark??'';
  cell.setAttribute('aria-label','Fila '+(1+Math.floor(i/3))+', columna '+(1+i%3)+': '+(mark??'vacía'));
  cell.setAttribute('aria-disabled',String(!canPlay));cell.classList.toggle('winning',game.line?.includes(i)===true);
  cell.textContent=mark==='X'?'×':mark==='O'?'○':'';
  cell.onclick=()=>{
   if(!canPlay||sent||liveGame!==game)return;
   if(game.local){playSoloTtt(game,i);return;}
   if(sendPlazaGame({type:'pet_game_move',id:game.id,stage:game.stage,action})){sent=true;for(const b of grid.children)b.setAttribute('aria-disabled','true');}
  };
  grid.append(cell);
 }
 controls.append(grid);
}
function closeCoopFossilGame(){
 const game=liveGame;if(!isCoopFossilOpen(game)&&!isWaitingFossilInvite(game))return;
 if(game.type==='pet_game_state'||isWaitingFossilInvite(game)){
  if(liveRosterReady())sendPlazaGame({type:'pet_game_cancel',id:game.id});
  else if(game.type==='pet_game_state')cancelGameOnReconnect=game.id;
 }
 setLiveGame(null);
}
function publicLivePlotPeers(){
 if(liveRoom!==WORLD_LIVE_REQUEST||liveSocket?.readyState!==1||!liveSelf)return [];
 return Object.values(livePeers).filter(peer=>String(peer.uid)!==String(liveSelf)&&/^[a-f0-9]{20}$/i.test(peer.friendId??''))
  .map(peer=>({...peer,id:peer.friendId}));
}
function liveRosterReady(){return liveSocket?.readyState===1&&!!liveSelf;}
function liveRoomCount(){return 1+Object.keys(livePeers).filter(uid=>uid!==String(liveSelf)).length;}
function renderPlazaGames(){
 const box=$('#plazaPlayers');if(!box)return;
 box.replaceChildren();
 const current=liveRosterReady()?Object.values(livePeers).filter(x=>String(x.uid)!==String(liveSelf)):[];
 const tools=document.createElement('div');tools.className='dino-social-buttons';
 tools.append(
  makeSocialButton('🌍 Ir a la plaza',requestPublicWorldEntry),
  makeSocialButton('🏡 Buscar Tierra',()=>{$('#visitSearch')?.scrollIntoView?.({block:'start'});$('#visitSearchName')?.focus({preventScroll:true});}),
  makeSocialButton('📨 Invitar amigos',()=>switchSocialTab('invite'))
 );
 box.append(tools);
 const inWorld=liveRoom===WORLD_LIVE_REQUEST,info=document.createElement('p');
 info.className='dino-live-room-info';
 info.textContent=liveRosterReady()?(inWorld?'🌍 '+activePublicWorldName():'🏡 Tierra privada')+' · '+liveRoomCount()+' en esta sala, incluyéndote.':
  'Aún no se ha recibido la lista de mascotas conectadas.';
 box.append(info);
 if(!current.length){
  const detail=document.createElement('p');
  detail.textContent=liveRosterReady()?(inWorld?'No hay otra mascota en este mundo ahora. Para veros, los dos tenéis que estar en el mismo mundo.':'Para ver las mascotas de tu mundo, vuelve a la plaza.'):(capuSyncMode==='android'?'Conecta CapuRex con tu cuenta y espera a que carguen las mascotas.':'Abre el juego desde Telegram y espera a conectar.');
  const preview=document.createElement('small');preview.textContent='⚽ Pelota · 🎾 Saltos por turnos · 🐾 Imita el gesto · ✊ Piedra, papel o tijera · ✕ Tres en raya · 🐚 Excavar en pareja.';
  box.append(detail,preview);
  return;
 }
 const picker=document.createElement('select');picker.setAttribute('aria-label','Mascota con la que quieres jugar');
 const old=plazaCurrentPeers.selected;
 for(const f of current){const o=document.createElement('option');o.value=f.uid;o.textContent=socialPetLabel(f);picker.append(o);}
 if(current.some(f=>String(f.uid)===String(old)))picker.value=old;
 picker.onchange=()=>{plazaCurrentPeers.selected=picker.value;};
 const choose=document.createElement('label');choose.htmlFor='plazaGamePartner';choose.textContent='¿Con quién quieres jugar?';picker.id='plazaGamePartner';
 box.append(choose);
 const modes=document.createElement('div');modes.className='dino-social-buttons';
 for(const [mode,label] of Object.entries(plazaModes).filter(([mode])=>mode==='fossils'?canInviteCoopFossils():!SOCIAL_GESTURE_MODES.has(mode))){
  const action=makeSocialButton(label,()=>inviteRosterPet(picker.value,mode));
  action.dataset.liveGameMode=mode;modes.append(action);
 }
 modes.append(makeSocialButton('🤝 Solicitar amistad',async()=>{
  const peer=livePeers[picker.value];if(!peer?.friendId)throw Error('Esta mascota todavía no puede recibir solicitudes.');
  await socialApi('/api/social/bonds',{target:peer.friendId,kind:'friend_request'});toast('🤝 Solicitud enviada.');await loadFriends();
 }));
 if(inWorld){
  const visitStatus=document.createElement('small');visitStatus.setAttribute('role','status');
  const report=t=>{visitStatus.textContent=t;visitStatus.hidden=!t;};report('');
  const visit=makeSocialButton('🏡 Visitar Tierra',async()=>{
   const peer=publicLivePlotPeers().find(p=>String(p.uid)===picker.value);
   if(!peer)throw Error('Esta mascota ya no está disponible en la sala.');
   await goToPublicExterior(peer,report);
  });
  const syncVisit=()=>{visit.hidden=!publicLivePlotPeers().some(p=>String(p.uid)===picker.value);};
  picker.addEventListener('change',syncVisit);syncVisit();
  const go=makeSocialButton('📍 Ir con esta mascota',async()=>{
   const peer=livePeers[picker.value];
   if(!livePeerVisible(peer,String(picker.value),performance.now())){
    if(!peer?.friendId){onlineMeetNotice('Esta mascota dejó de estar disponible.');return;}
    await goToPublicExterior({...peer,id:peer.friendId},report);
    return;
   }
   const shown=livePeerSceneX(peer);
   if(!Number.isFinite(shown)){await goToPublicExterior({...peer,id:peer.friendId},report);return;}
   const x=sceneRef?.parcelView?logicalRoadX(shown):roadSide(shown)?shown:outdoorSpawnX(Math.max(80,Math.min(WORLD_W-80,shown)));
   rememberLiveMeetOrigin();liveMeetOrigin.pending=false;dinoMeetFocus={uid:String(peer.uid),name:peer.name};
   closeSocialHub();travelToDinoSpot({key:'meet',x,reach:54},'el punto de encuentro con '+peer.name);
   syncLiveMeetGuide();
  });
  const visitRow=document.createElement('div');visitRow.className='dino-social-buttons';visitRow.append(go,visit);
  box.append(picker,visitRow,visitStatus,modes);
 }else box.append(picker,modes);
}
let fossilWaitTimer=null;
function tttTransitionSound(before,after){
 if(before?.mode!=='ttt'||after?.mode!=='ttt'||!after.id||before.id!==after.id||
    before.type!=='pet_game_state'||before.paused||after.paused||
    !isTttBoardOpen(before)||!isTttBoardOpen(after)||
    before.cells?.length!==9||after.cells?.length!==9||!['X','O'].includes(after.mark))return null;
 let placed=0;
 for(let i=0;i<9;i++){
  const a=before.cells[i],b=after.cells[i];
  if(a===b)continue;
  if(a!==null||!['X','O'].includes(b))return null;
  placed++;
 }
 if(placed!==1)return null;
 if(after.type==='pet_game_state')return 'boardTap';
 if(after.type==='pet_game_result'){
  const winner=['X','O'].find(mark=>soloTttWinningLine(after.cells,mark));
  if(winner)return winner===after.mark?'roundWin':'roundLoss';
  if(after.cells.every(mark=>['X','O'].includes(mark)))return 'roundDraw';
 }
 return null;
}
function setLiveGame(game){
 const tttCue=tttTransitionSound(liveGame,game);
 if(liveGame!==game){clearTimeout(soloTttTimer);soloTttTimer=null;}
 clearInterval(fossilWaitTimer);fossilWaitTimer=null;
 const newCoop=isCoopFossilOpen(game)&&!$('#liveGameBar')?.classList.contains('coop-excavation');
 const newTtt=isTttBoardOpen(game)&&!$('#liveGameBar')?.classList.contains('ttt-game');
 if((newCoop||newTtt)&&sceneRef){
  closeFossilDig(false);closeFossilPartners();closeDinoDestinations(false);closeDinoPlanPanel();closeSocialHub();
  player?.setVelocityX(0);setMapRoute(null);resetEdgeSteering();touchDirection=0;autoWalkDirection=0;autoWalkUntil=0;
 }
 const tttFocus=document.activeElement?.dataset?.tttCell,openRpsHistory=liveGame?.id===game?.id&&$('#liveGameControls .rps-history')?.open===true;
 liveGame=game;if(!game){fossilOpenedGameId=null;tttOpenedGameId=null;}
 const bar=$('#liveGameBar'),controls=$('#liveGameControls'),heading=$('#liveGameTitle'),notice=$('#liveGameNotice');
 if(!bar||!controls||!heading||!notice)return;
 bar.hidden=!game;bar.classList.toggle('game-invitation',game?.type==='pet_game_invitation'||isWaitingFossilInvite(game));bar.classList.toggle('coop-excavation',isCoopFossilOpen(game));bar.classList.toggle('ttt-game',isTttBoardOpen(game));bar.classList.toggle('rps-game',isRpsPanel(game));bar.classList.toggle('rhythm-game',isCoopStepsPanel(game));controls.replaceChildren();
 dockSocialGameBar();syncTelegramBackButton();if(!game)return;
 if(tttCue)playDinoSound(tttCue);
 heading.textContent=(plazaModes[game.mode]||'🎮 Partida')+(game.other?' · '+game.other:'');
 notice.textContent=game.type==='pet_game_invitation'?game.from+({fossils:' quiere excavar contigo.',muck:' quiere gastarte una broma. Puedes decir que no.',tease:' quiere hacerte una mueca. Puedes decir que no.'}[game.mode]||' quiere jugar contigo.'):(game.notice||'')+(game.cue?' · Imita: '+plazaMoves[game.cue]:'')+(game.score?' · '+game.score.join('–'):'');
 if(isWaitingFossilInvite(game)){
  notice.textContent='Esperando a '+(game.other||'la otra mascota')+'…';
  const timer=document.createElement('span');timer.className='fossil-wait-clock';timer.setAttribute('aria-hidden','true');notice.append(timer);
  const end=performance.now()+Math.min(30000,Math.max(0,Number(game.remainingMs)||0));
  const cancel=makeSocialButton('Cancelar invitación',()=>{
   if(liveGame===game&&sendPlazaGame({type:'pet_game_cancel',id:game.id}))cancel.disabled=true;
  });controls.append(cancel);
  const tick=()=>{
   const seconds=Math.max(0,Math.ceil((end-performance.now())/1000)),label=' · '+seconds+' s';
   if(timer.textContent!==label)timer.textContent=label;
   if(!seconds&&liveGame===game){setLiveGame(null);toast('🐚 La invitación a excavar caducó.');}
  };
  tick();if(liveGame===game)fossilWaitTimer=setInterval(tick,250);
  return;
 }
 if(game.type==='pet_game_invitation'){
  const accept=makeSocialButton(game.mode==='ball'?'⚽ Jugar con la pelota':game.mode==='fossils'?'🐚 Cepillar fósiles':'Jugar',()=>{if(sendPlazaGame({type:'pet_game_answer',id:game.id,accept:true}))setLiveGame(null);});
  const refuse=makeSocialButton('Ahora no',()=>{sendPlazaGame({type:'pet_game_answer',id:game.id,accept:false});setLiveGame(null);});
  controls.append(accept,refuse);setTimeout(()=>{if(liveGame===game)setLiveGame(null);},30500);
 }else{
  const duration=Number(game.remainingMs);if(!game.local&&game.type==='pet_game_state'&&Number.isFinite(duration)&&duration>=0)setTimeout(()=>{if(liveGame===game){setLiveGame(null);toast('🎮 La partida caducó. Puedes enviar otra invitación.');}},duration+250);
  if(isCoopFossilOpen(game)){
   const found=(game.tiles??[]).filter(t=>t?.brushed===2&&t.kind).length;
   notice.textContent=(game.notice??'')+' · '+found+' de 3 fósiles';
   renderCoopFossilBoard(controls,game);
   controls.append(makeSocialButton(game.type==='pet_game_result'?'Cerrar':'Salir del juego',closeCoopFossilGame));
   if(newCoop)controls.lastElementChild?.focus();
   return;
  }
  if(isCoopStepsPanel(game)){
   const jumps=game.mode==='jumps',result=game.type==='pet_game_result',enabled=!!game.actions?.length&&!game.paused&&!result;
   notice.textContent=game.notice??'';
   const rhythm=document.createElement('div'),cue=document.createElement('strong'),steps=document.createElement('div'),feedback=document.createElement('small');
   rhythm.className='rhythm-status';cue.className='rhythm-cue';cue.dataset.rhythmCue=game.cue??'';
   cue.textContent=result?'✓ Reto completado':game.paused?'⏸ En pausa':jumps?(enabled?'⬆️ Salta ahora':'↻ Espera tu turno'):plazaMoves[game.cue]||'—';
   steps.className='rhythm-progress';steps.setAttribute('role','progressbar');steps.setAttribute('aria-label',jumps?'Saltos completados':'Gestos acertados');
   steps.setAttribute('aria-valuemin','0');steps.setAttribute('aria-valuemax','4');steps.setAttribute('aria-valuenow',String(game.stage));
   steps.textContent=game.stage+(jumps?' de 4 saltos':' de 4 acertados');rhythm.append(cue,steps);controls.append(rhythm);
   feedback.id='rhythmFeedback';feedback.setAttribute('role','status');feedback.hidden=true;controls.append(feedback);
   const actions=document.createElement('div');actions.className='dino-social-buttons rhythm-actions';
   for(const action of game.actions??[])if(enabled){
    const button=makeSocialButton(plazaMoves[action],()=>{
     if(liveGame!==game||!sendPlazaGame({type:'pet_game_move',id:game.id,stage:game.stage,action}))return;
     if(!feedback.hidden){feedback.textContent='';feedback.hidden=true;}
     for(const b of actions.querySelectorAll('[data-imitate-move]'))b.disabled=true;
     setTimeout(()=>{if(liveGame===game)for(const b of actions.querySelectorAll('[data-imitate-move]'))b.disabled=false;},500);
    });
    button.dataset.imitateMove=action;actions.append(button);
   }
   const exit=makeSocialButton(result?'Cerrar':'Dejar partida',()=>exitRoundPanel(game));actions.append(exit);controls.append(actions);
   if(result)exit.focus();
   return;
  }
  if(isRpsPanel(game)){
   const score=Array.isArray(game.score)?' · Tú '+game.score[0]+'–'+game.score[1]+' '+(game.other||'Rival'):'';
   notice.textContent=(game.notice??'')+score;
   renderRpsRounds(controls,game,openRpsHistory);
   const actions=document.createElement('div');actions.className='dino-social-buttons rps-actions';
   for(const action of game.actions??[])actions.append(makeSocialButton(plazaMoves[action],()=>{
    if(liveGame===game&&sendPlazaGame({type:'pet_game_move',id:game.id,stage:game.stage,action}))for(const b of actions.querySelectorAll('button[data-rps-choice]'))b.disabled=true;
   }));
   [...actions.children].forEach(b=>{b.dataset.rpsChoice='';});
   const close=makeSocialButton(game.type==='pet_game_result'?'Cerrar':'Dejar partida',()=>exitRoundPanel(game));
   actions.append(close);controls.append(actions);
   if(game.type==='pet_game_result')close.focus();
   return;
  }
  if(game.mode==='ttt'){
   if(isTttBoardOpen(game)){
    if(game.type==='pet_game_state')notice.textContent=(game.notice??'')+' · Tú: '+game.mark;
    renderTttBoard(controls,game);
    if(game.local&&game.type==='pet_game_result')controls.append(makeSocialButton('Revancha',()=>startSoloTtt(game.other)));
    controls.append(makeSocialButton(game.type==='pet_game_result'?'Cerrar':'Dejar partida',()=>exitTttBoard(game)));
    if(game.type==='pet_game_result')controls.lastElementChild?.focus();
    else if(newTtt||tttFocus!=null)(controls.querySelector('[data-ttt-cell="'+(tttFocus??'0')+'"]')??controls.lastElementChild)?.focus();
   }else{
    if(!game.paused)notice.textContent=game.type==='pet_game_result'?game.notice:game.other+' ha abierto un tablero.';
    controls.append(makeSocialButton(game.type==='pet_game_result'?'Ver resultado':'Abrir tablero',()=>{if(liveGame===game){tttOpenedGameId=game.id;setLiveGame(game);}}));
    controls.append(makeSocialButton(game.type==='pet_game_result'?'Cerrar':'Ahora no',()=>exitTttBoard(game)));
   }
   return;
  }
  if(game.mode==='fossils'&&game.suggested){
   if(!game.paused)notice.textContent=game.other+' está excavando. Puedes seguir paseando.';
   controls.append(makeSocialButton('🐚 Cepillar fósiles',()=>{if(liveGame===game){fossilOpenedGameId=game.id;setLiveGame(game);}}));
  }else for(const action of game.actions||[])controls.append(makeSocialButton(game.mode==='ball'?'⚽ Devolver pelota':plazaMoves[action]||action,()=>sendPlazaGame({type:'pet_game_move',id:game.id,stage:game.stage,action})));
  controls.append(makeSocialButton(game.mode==='ball'?'Dejar la pelota':'Salir del juego',()=>{
   if(canResumeLiveGame(game)&&!liveRosterReady())cancelGameOnReconnect=game.id;
   else sendPlazaGame({type:'pet_game_cancel',id:game.id});
   setLiveGame(null);
  }));
 }
}
const DINO_SOCIAL_CUES={wave:'greetChirp',kiss:'kissPop',tease:'teaseRasp',prank:'confettiRustle'};
let lastDinoSocialCueAt=-Infinity;
function playDinoSocialCue(mode,strength=1){
 const ctx=dinoAudioContext,cue=DINO_SOCIAL_CUES[mode];
 if(!Object.hasOwn(DINO_SOCIAL_CUES,mode)||!dinoSoundEnabled||ctx?.state!=='running'||document.hidden)return;
 const now=performance.now();
 if(now-lastDinoSocialCueAt<520)return;
 if(playDinoSound(cue,'trail',strength))lastDinoSocialCueAt=now;
}
function onlinePetSprite(uid){return String(uid)===String(liveSelf)?player:peerSprites[uid]?.sprite;}
function showLiveGameEffect(m,local=false){
 const scene=sceneRef,a=local?player:onlinePetSprite(m.from),b=local?player:onlinePetSprite(m.to);
 if(!scene||!a||!b||m.mode==='ttt')return;
 // Other players' gestures still show visually, but only participants hear them.
 const personal=local||!!liveSelf&&(String(m.from)===String(liveSelf)||String(m.to)===String(liveSelf));
 if(personal)playDinoSocialCue(m.mode,a===player?1:.76);
 const speak=(sprite,text)=>{
  const gl=scene.add.text(sprite.x,sprite.y-87+dinoForegroundY(sprite),text,{fontSize:'25px',stroke:'#fff8e6',strokeThickness:3}).setOrigin(.5).setDepth(16);
  scene.tweens.add({targets:gl,y:gl.y-26,alpha:0,duration:820,onComplete:()=>gl.destroy()});
 };
 if(m.mode==='ball'||m.mode==='muck'){
  const ay=a.y+dinoForegroundY(a);
  const ball=m.mode==='ball'?createVisibleBall(a.x,ay+11).setDisplaySize(31,31):muckProp(scene,a.x,ay-28);
  const x=a.x,y=ball.y,arrival=b.y+dinoForegroundY(b)+(m.mode==='ball'?11:-18),landX=local&&m.mode==='muck'?a.x+(a.flipX?-105:105):null;
  const tween={t:0};
  if(m.mode==='ball')playDinoSound('ballTap','trail',.9);
  scene.tweens.add({targets:tween,t:1,duration:m.mode==='ball'?330:570,onUpdate:()=>{const v=neighborGameArc({x,y},{x:landX??b.x,y:landX!==null?GROUND_Y-5:arrival},tween.t,37);ball.setPosition(v.x,v.y);},onComplete:()=>{ball.destroy();if(!b.active)return;if(m.mode==='ball')playDinoSound('ballTap','trail',.72);if(m.mode==='muck'){playDinoSound('muckPlof','trail',.82);scene.createPickupSpark(landX??b.x,landX!==null?GROUND_Y-5:b.y-18,0xa47250);}speak(b,m.mode==='ball'?'⚽':'💩');}});
 }else if(m.mode==='wave'||m.mode==='kiss'||m.mode==='prank'){
  if(a===player&&!isSleeping){specialAnim='dino-dance';specialAnimUntil=Date.now()+650;}
  const sprite=local?a:b;
  if(m.mode==='wave'){speak(a,'👋');if(!local)speak(b,'🙂');}
  else{
   const icons=m.mode==='kiss'?['💗','💕','💗']:['🎉','✨','🎊','😄','✨'];
   icons.forEach((icon,i)=>{
    const particle=scene.add.text(sprite.x+(i-(icons.length-1)/2)*21,sprite.y-53+dinoForegroundY(sprite),icon,{fontSize:'21px'}).setOrigin(.5).setDepth(16);
    scene.tweens.add({targets:particle,y:particle.y-42-(i%3)*15,alpha:0,duration:620+i*92,onComplete:()=>particle.destroy()});
   });
   if(!local&&m.mode==='kiss')speak(a,'😘');
  }
 }else if(m.mode==='rps'&&Array.isArray(m.choices)){
  speak(a,plazaMoves[m.choices[0]]?.split(' ')[0]||'');speak(b,plazaMoves[m.choices[1]]?.split(' ')[0]||'');
 }else{
  if(a===player&&a.body?.blocked.down&&m.action==='jump')a.setVelocityY(-290);
  if(a===player){specialAnim=m.action==='jump'?'dino-play':'dino-dance';specialAnimUntil=Date.now()+520;}
  else scene.tweens.add({targets:a,angle:m.action==='turn'?13:7,duration:140,yoyo:true});
  speak(a,m.action==='jump'?'✨':m.action==='paw'?'🐾':m.mode==='tease'?'😛':'🎵');
  if(m.mode==='tease'&&!local)speak(b,'😄');
 }
}
function handlePlazaGameMessage(m){
 if(liveGame?.local){
  if(['pet_game_invitation','pet_game_state','pet_game_waiting'].includes(m.type)&&m.id)sendPlazaGame({type:'pet_game_cancel',id:m.id});
  return;
 }
 if(canResumeLiveGame(m)&&cancelGameOnReconnect===m.id)return;
 if(m.type==='pet_game_invitation'||m.type==='pet_game_state'||m.type==='pet_game_waiting'){
  const first=m.type==='pet_game_state'&&m.id!==liveGame?.id;
  if(first){closeSocialHub();toggleMobileActions(false);document.activeElement?.blur?.();}
  setLiveGame(m);
  if(first&&m.mode==='ball'&&m.actions?.includes('pass'))toast('⚽ '+m.other+' te pasa la pelota. Toca Pelota para devolverla.');
  if(first&&m.mode==='fossils'&&m.suggested)toast('🐚 '+m.other+' está excavando cerca de ti.');
  return;
 }
 if(m.type==='pet_game_effect'){
  showLiveGameEffect(m);
  const fromMe=String(m.from)===String(liveSelf),toMe=String(m.to)===String(liveSelf);
  if(toMe&&!fromMe&&['ball','rhythm','jumps','ttt'].includes(m.mode)){
   const who=socialPetLabel(livePeers[m.from]||{name:liveGame?.other||'Tu compañero'});
   const message=m.mode==='ball'?who+' te pasó la pelota.':m.mode==='ttt'?who+' marcó una casilla.':who+' hizo '+(plazaMoves[m.action]||'su jugada')+'.';
   toast(message,2800);
  }
  if(SOCIAL_GESTURE_MODES.has(m.mode)){
   const own=String(m.from)===String(liveSelf),other=livePeers[own?m.to:m.from];
   const name=other?socialPetLabel(other):'la otra mascota';
   const effectLabels={muck:['💩 Le tiraste caca a ','💩 Te tiró caca: '],tease:['😜 Le hiciste una mueca a ','😜 Te hizo una mueca: '],prank:['🎉 Broma de confeti para ','🎉 Broma de confeti de '],kiss:['😘 Enviaste un besito a ','😘 Besito de '],wave:['👋 Saludaste a ','👋 Te saluda ']};
   socialGameFeedback(effectLabels[m.mode][own?0:1]+name+'.',m.mode);
  }
  return;
 }
 if(m.type==='pet_game_end'){
  if(liveGame&&m.id&&liveGame.id!==m.id)return;
  const playedMode=liveGame?.mode;
  if(m.id===cancelGameOnReconnect)cancelGameOnReconnect=null;
  if(m.mode==='fossils'&&m.completed===true&&m.id===liveGame?.id&&playedMode==='fossils'&&liveGame.type==='pet_game_state'){
   if(!careMemory.albumCoopFossils){
    careMemory={...careMemory,albumCoopFossils:careCalendarDay()};renderDinoAlbum();saveProgress();
   }
   setLiveGame({...liveGame,type:'pet_game_result',notice:m.notice,tiles:m.tiles,actions:[],remainingMs:null});$('#liveGameControls')?.lastElementChild?.focus();return;
  }
  if(isCoopStepsPanel(liveGame)&&m.mode===playedMode&&m.completed===true&&m.id===liveGame.id&&liveGame.type==='pet_game_state'){
   setLiveGame({...liveGame,type:'pet_game_result',notice:m.notice,cue:null,stage:m.stage,actions:[],remainingMs:null,paused:false});
   if(m.earned){loadWallet();toast(m.notice+' +1 ⭐ del juego.');}
   meters.happiness=Math.min(100,meters.happiness+12);rememberPetCare('play');showPetThought('💚');updateHud();saveProgress();return;
  }
  if(m.mode==='rps'&&m.completed===true&&m.id===liveGame?.id&&playedMode==='rps'&&liveGame.type==='pet_game_state'){
   setLiveGame({...liveGame,type:'pet_game_result',notice:m.notice,score:m.score,rounds:m.rounds,actions:[],remainingMs:null,paused:false});
   if(m.earned){loadWallet();toast(m.notice+' +1 ⭐ del juego.');}
   meters.happiness=Math.min(100,meters.happiness+12);rememberPetCare('play');showPetThought('💚');updateHud();saveProgress();return;
  }
  if(m.mode==='ttt'&&m.completed===true&&m.id===liveGame?.id&&playedMode==='ttt'){
   setLiveGame({...liveGame,type:'pet_game_result',notice:m.notice,cells:m.cells,line:m.line,actions:[],remainingMs:null,paused:false});
   if(m.earned){loadWallet();toast(m.notice+' +1 ⭐ del juego.');}
   meters.happiness=Math.min(100,meters.happiness+12);rememberPetCare('play');showPetThought('💚');updateHud();saveProgress();return;
  }
  setLiveGame(null);
  if(m.earned){loadWallet();toast(m.notice+' +1 ⭐ del juego.');}
  else if(m.notice!=='¡Broma entre amigos, aceptada por los dos!'||!socialGamePanelOpen())socialGameFeedback(m.notice);
  if(m.notice?.startsWith('¡')){meters.happiness=Math.min(100,meters.happiness+12);rememberPetCare(playedMode==='ball'?'ball':'play');showPetThought('💚');updateHud();saveProgress();}
  return;
 }
 if(m.type==='pet_game_notice'&&m.mode==='rhythm'&&m.reason==='wrong_gesture'){
  if(liveGame?.id===m.id&&liveGame.stage===m.stage){
   const feedback=$('#rhythmFeedback');if(feedback){feedback.hidden=false;feedback.textContent=m.notice;}
   $('#liveGameControls')?.querySelectorAll('[data-imitate-move]').forEach(b=>b.disabled=false);
  }
  return;
 }
 if(m.type==='pet_game_notice'){if(!SOCIAL_GESTURE_MODES.has(m.mode)&&liveGame&&!isWaitingFossilInvite()&&$('#liveGameNotice'))$('#liveGameNotice').textContent=m.notice;else socialGameFeedback(m.notice);}
}
// CapuRex plot presentation only. The existing room/socket remains authoritative.
const DINO_PLOT_SPAWN_X=1800;
const DINO_PLOT_ORIGIN=1700,DINO_PLOT_LEFT=1290,DINO_PLOT_RIGHT=2180;
const DINO_PLOT_ART=Object.freeze({
 home:Object.freeze({'🏡':'cabin','⛺':'camp','🏰':'castle'}),
 decor:Object.freeze({'🌳':'tree','🌸':'flowers','🍄':'fungi','🪨':'stones'}),
 water:Object.freeze({'💧':'pond','🛁':'bath','🥚':'nest'})
});
let dinoPlotScenePreview=null;
function normalizePlotSceneDesign(design){
 const choose=(slot,fallback)=>typeof design?.[slot]==='string'&&Object.hasOwn(DINO_PLOT_ART[slot],design[slot])?DINO_PLOT_ART[slot][design[slot]]:fallback;
 return {home:choose('home','cabin'),decor:choose('decor','tree'),water:choose('water','pond')};
}
function rememberPlotSceneDesign(roomName,plot){
 if(typeof roomName!=='string'||!roomName.startsWith('plot:')||roomName==='plot:mine')return;
 dinoPlotScenePreview={room:roomName,look:normalizePlotSceneDesign(plot)};
}
function plotSceneArt(scene,key,w,h,draw){
 if(scene.textures.exists(key))return key;
 const tex=scene.textures.createCanvas(key,w,h);draw(tex.getContext());tex.refresh();return key;
}
function plotSceneGroundArt(scene){
 return plotSceneArt(scene,'dm-plot-glade',1800,680,c=>{
  const {oval,poly,line,fade}=shelterCanvasTools(c);
  c.fillStyle=fade('#759aab','#e9e9c2',540);c.fillRect(0,0,1800,680);
  oval(1060,163,75,47,'#ffe9ae55');oval(1060,163,36,32,'#fff0bb');
  for(const [x,y,s] of [[225,176,.8],[510,128,1],[1240,210,1.3],[1550,141,1]]) {
   oval(x,y,74*s,12*s,'#f9f1d89e');oval(x+11*s,y-9*s,40*s,13*s,'#f9f1d879');
  }
  poly([[0,430],[0,310],[163,263],[278,305],[446,234],[620,302],[800,247],[1008,325],[1160,275],[1480,314],[1650,256],[1800,303],[1800,532],[0,532]],fade('#bccdb3','#8fae8a',490));
  poly([[0,476],[0,355],[144,323],[331,368],[480,316],[730,367],[944,329],[1150,381],[1440,331],[1610,367],[1800,320],[1800,526],[0,526]],fade('#a7c39e','#6e956e',500));
  c.fillStyle=fade('#abc382','#587852',620);c.fillRect(0,505,1800,175);
  poly([[0,577],[1800,566],[1800,680],[0,680]],fade('#b99b6d','#64584e',780));
  oval(900,566,685,22,'#bea372ac');oval(900,564,545,12,'#dbc18c55');
  let n=292181;const random=()=>{n=(Math.imul(n,1664525)+1013904223)|0;return (n>>>0)/4294967296;};
  for(let i=0;i<380;i++){
   const x=random()*1800,y=516+random()*158,r=1+random()*6;
   oval(x,y,r,1+random()*1.8,i%4?'#5c735742':'#f4dfae75');
  }
  for(const x of [393,414,437,465,1339,1364,1386,1421]){
   const y=550+(x%4)*2;
   line([[x,y],[x,y-33]],'#675648',5);line([[x-4,y-15],[x+5,y-12]],'#e3c183',1);
  }
  for(const x of [398,1350]){line([[x,529],[x+60,529]],'#986d52',4);line([[x,541],[x+60,541]],'#b88b61',3);}
 });
}
function plotSceneHomeArt(scene,home){
 return plotSceneArt(scene,'dm-plot-home-'+home,340,270,c=>{
  if(home==='cabin'||home==='camp'){
   paintShelterOutside(c,{type:home==='cabin'?'cabin':'tent',palette:home==='cabin'?'forest':'sand',entry:home==='cabin'?'arched':'square',decor:home==='cabin'?'golden_lanterns':'trail_crystals'});
   return;
  }
  const {curve,oval,poly,line,fade,shine}=shelterCanvasTools(c);
  const stone=fade('#d0c8b3','#67828a',240),shade='#627987',edge='#3f525e';
  oval(170,239,130,15,'#2d473c66');
  curve(80,101,179,128,8,stone);
  for(const [x,y,w,h] of [[41,87,68,146],[231,87,68,146],[127,63,86,120]]){
   curve(x,y,w,h,6,stone);line([[x+2,y+5],[x+2,y+h-5]],shade,2);
   for(let j=1;j<5;j++)line([[x+4,y+j*18],[x+w-5,y+j*18]],'#53676e49',1.8);
   for(let j=0;j<3;j++)curve(x+j*(w-17)/2,y-10,17,18,3,j===1?'#91a7a4':'#c6c4ac');
   curve(x+w/2-7,y+24,14,24,7,edge);curve(x+w/2-4,y+27,8,17,4,'#f9d692');
  }
  poly([[125,67],[169,32],[215,67],[210,77],[130,77]],fade('#795d7b','#4a405d',100));
  line([[170,33],[170,10]],edge,2);poly([[171,11],[204,14],[195,24],[171,24]],'#b86d67');
  curve(139,155,62,77,27,edge);curve(148,162,44,70,20,'#514b4c');
  for(let x=156;x<=186;x+=10)line([[x,180],[x,229]],'#c28e6374',2);
  oval(183,202,3,3,'#f6d990');
  for(const x of [127,213]){
   oval(x,183,25,24,shine(x,183,24,'#ffec9988'));curve(x-4,178,8,12,2,'#eece83');
  }
  curve(131,227,78,8,4,'#8e9b91');
 });
}
function plotSceneDecorArt(scene,decor){
 if(decor==='tree'&&scene.textures.exists('dm-tree-1'))return 'dm-tree-1';
 return plotSceneArt(scene,'dm-plot-decor-'+decor,176,160,c=>{
  const {curve,oval,line,poly,fade}=shelterCanvasTools(c);
  oval(88,144,74,12,'#294a3647');
  if(decor==='flowers'){
   for(let j=0;j<15;j++){
    const x=17+(j*29)%139,y=137-(j*29)%44;
    line([[x-2,143],[x,y]],'#52774e',1.6);oval(x+4,y+8,5,2,'#81a565');
    for(let i=0;i<5;i++){const a=i*6.283/5;oval(x+5*Math.cos(a),y+5*Math.sin(a),4.4,3.8,j%3===0?'#f4abd0':j%3===1?'#f4dbae':'#ce829f');}
    oval(x,y,2.4,2.4,'#fff0a0');
   }
  }else if(decor==='fungi'){
   for(const [x,y,r] of [[35,136,18],[111,140,21],[70,130,32],[136,136,13],[89,147,16]]){
    curve(x-r*.2,y-r*.8,r*.4,r*.89,3,'#f1dcc1');oval(x,y-r*.85,r,r*.44,'#704559');
    oval(x,y-r*.99,r*.91,r*.39,'#b86a60');oval(x-r*.35,y-r*1.11,r*.12,r*.06,'#f5dabd');oval(x+r*.26,y-r*.99,r*.08,r*.05,'#ffe4bf');
   }
  }else if(decor==='stones'){
   for(const [x,y,w,h] of [[29,141,27,21],[88,139,44,57],[134,145,27,31],[59,148,19,17]]){
    poly([[x-w,y],[x-w*.8,y-h*.55],[x-w*.18,y-h],[x+w*.48,y-h*.8],[x+w,y],[x+w*.35,y+4]],fade('#b3b0a5','#586e70',148));
    poly([[x-w*.8,y-h*.55],[x-w*.18,y-h],[x+w*.48,y-h*.8],[x+w*.17,y-h*.52],[x-w*.35,y-h*.3]],'#c8c0ab');
    line([[x-w*.7,y-3],[x-w*.35,y-5],[x-w*.2,y]],'#789264',3);
   }
  }else{
   line([[90,140],[87,58]],'#705341',17);
   for(const [x,y,rx,ry] of [[87,55,44,39],[50,66,34,32],[121,71,35,34]]){oval(x,y,rx,ry,'#397159');oval(x-4,y-8,rx*.83,ry*.68,'#77a569');}
  }
 });
}
function plotSceneSpecialArt(scene,water){
 return plotSceneArt(scene,'dm-plot-special-'+water,202,108,c=>{
  const {curve,oval,line,fade}=shelterCanvasTools(c);
  oval(101,94,83,10,'#294a3647');
  if(water==='pond'){
   oval(101,74,90,25,'#4e7662');oval(101,71,83,23,'#92a88a');
   oval(100,70,76,19,fade('#a8ddcc','#3d7c88',97));oval(84,68,43,9,'#94d4ca62');
   for(const [x,y] of [[47,65],[110,74],[140,67]]){oval(x,y,10,3,'#689c6d');line([[x,y],[x+4,y-1]],'#bfd28a',.9);}
   line([[62,81],[80,82],[93,81]],'#d2f3dd',1.4);
   for(const x of [22,30,163,172,178])line([[x,70],[x+2,49],[x+7,42]],'#6c8358',1.8);
  }else if(water==='bath'){
   for(const x of [48,152])curve(x-6,77,12,18,4,'#54514b');
   curve(26,42,150,46,16,fade('#b5c9b8','#568580',88));oval(101,49,77,18,'#d7e4c9');oval(101,49,68,13,'#6eb6b7');
   line([[53,69],[82,76],[144,71]],'#edf0cd',1.5);
   for(const [x,y,r] of [[80,45,5],[90,42,6],[133,51,4],[143,44,7],[66,51,3]]){oval(x,y,r,r,'#eff7e1');oval(x-1,y-2,r*.46,r*.3,'#ffffff');}
  }else{
   oval(101,78,78,23,'#755744');oval(101,74,76,23,'#c29563');oval(101,72,61,15,'#826249');
   for(const [x,y,r,col] of [[74,64,16,'#e1ba91'],[105,61,18,'#f4d8a8'],[131,68,14,'#abc8a4']]){
    oval(x,y,r,r*1.31,col);oval(x-r*.21,y-r*.25,r*.35,r*.44,'#fff0c47f');oval(x+r*.45,y+4,2,1.4,'#856d5f73');
   }
   for(let i=0;i<13;i++){const x=28+i*11,y=85+i%3*3;line([[x,y],[x+15,y+3],[x+27,y-2]],i%2?'#e1bd7c':'#99704e',2.2);}
  }
 });
}
function clearPrivatePlotScene(scene){
 const view=scene?.privatePlotScene;if(!view)return;
 view.container.destroy();scene.privatePlotScene=null;
}
function renderPrivatePlotScene(scene,roomName){
 if(!scene?.add||typeof roomName!=='string'||!roomName.startsWith('plot:'))return;
 const look=roomName==='plot:mine'?normalizePlotSceneDesign(landDesign):(dinoPlotScenePreview?.room===roomName?dinoPlotScenePreview.look:normalizePlotSceneDesign(null));
 const stamp=roomName+'|'+look.home+'|'+look.decor+'|'+look.water;
 if(scene.privatePlotScene?.stamp===stamp)return;
 clearPrivatePlotScene(scene);
 const container=scene.add.container(DINO_PLOT_ORIGIN,0).setDepth(1.81);
 const build=(x,y,key,ox,oy)=>scene.add.image(x,y,key).setOrigin(ox,oy);
 const background=build(0,GROUND_Y+124,plotSceneGroundArt(scene),.5,1);
 const decorTexture=plotSceneDecorArt(scene,look.decor);
 const decor=build(-270,GROUND_Y+6,decorTexture,.5,.92);if(look.decor==='tree')decor.setScale(.77);
 const house=build(-14,GROUND_Y-235,plotSceneHomeArt(scene,look.home),.5,0);
 const special=build(306,GROUND_Y+11,plotSceneSpecialArt(scene,look.water),.5,.87);
 container.add([background,decor,house,special]);
 scene.privatePlotScene={stamp,container};
}
function confinePrivatePlotPlayer(scene,sprite){
 if(!scene?.privatePlotScene||!sprite?.body)return;
 const x=Math.max(DINO_PLOT_LEFT,Math.min(DINO_PLOT_RIGHT,sprite.x));
 if(Math.abs(x-sprite.x)<.001)return;
 const y=sprite.y,vy=sprite.body.velocity.y;
 sprite.body.reset(x,y);sprite.setVelocity(0,vy);sprite.setAcceleration(0,0);
}

let worldMeetInvite=null,liveMeetVisit=null,liveMeetOrigin=null,dinoMeetFocus=null,onlineRosterNext=null,onlineRosterSig='',onlineRosterRequest=null,onlineMeetSig='';
let neighborhood=null,neighborhoodMailbox=null;
const NEIGHBOR_SAFE_EDGE=140,ROAD_CHUNK=1200,ROAD_DRAW_AHEAD=1450,ROAD_WORLD_LIMIT=720000;
const STREET_LOCALS={
 left:[
  {key:'local-trufa',name:'Trufa',art:10,shape:'frill',color:'#9b826b',accent:'#f2cf9a',shelter:'cabin',palette:'forest',entry:'canopy',decor:'fern',distance:340,hello:'Mi cabaña huele a madera y a bellotas. ¿Echamos unos pases?'},
  {key:'local-sauce',name:'Sauce',art:4,shape:'sail',color:'#b996b8',accent:'#ecd9c4',shelter:'chalet',palette:'forest',entry:'square',decor:'pots',distance:1070,hello:'Desde el balcón de mi chalet veo hasta el valle. ¿Vienes de allí?'},
  {key:'local-alba',name:'Alba',art:1,shape:'frill',color:'#809bc0',accent:'#f2cfa0',shelter:'tent',palette:'moon',entry:'arch',decor:'starlight_garland',distance:1600,hello:'Prefiero mi tienda a un castillo. Por la noche oigo los grillos sin abrir una ventana.'}
 ],
 right:[
  {key:'local-ambar',name:'Ámbar',art:6,shape:'sail',color:'#b88752',accent:'#eed39b',shelter:'cave',palette:'sand',entry:'arch',decor:'trail_crystals',distance:340,hello:'Dentro de mi cueva se está fresquísimo. Fuera hay sitio de sobra para jugar.'},
  {key:'local-cobre',name:'Cobre',art:9,shape:'horns',color:'#b66a52',accent:'#f3bf80',shelter:'garage',palette:'sand',entry:'square',decor:'pots',distance:1070,hello:'Mi garaje es para bicis y patinetes, pero siempre dejo un rincón para la pelota.'},
  {key:'local-opalo',name:'Ópalo',art:8,shape:'frill',color:'#c590a0',accent:'#f2d8ab',shelter:'castle',palette:'moon',entry:'arch',decor:'golden_lanterns',distance:1600,hello:'Parece un castillo muy serio hasta que enciendo los faroles. Luego dan ganas de celebrar algo.'}
 ]
};
function activeConnectedLand(){return liveMeetVisit&&!liveMeetVisit.pending?liveMeetVisit.terrain??null:null;}
function connectedLandLook(raw){
 return raw?.shelter?readShelter({type:raw.shelter,palette:raw.color,entry:raw.entry,decor:raw.decor,flag:raw.flag,sign:raw.sign}).appearance:null;
}
function roadX(side,d){return side==='left'?-d:WORLD_W+d;}
function roadDistance(side,x){return side==='left'?-x:x-WORLD_W;}
function roadSide(x){return x<0?'left':x>WORLD_W?'right':null;}
function roadSign(side){return side==='left'?-1:1;}
// The marked foreground lane applies to all exterior maps. Bodies retain
// their server/Arcade coordinates, including when walking into shallow water.
const DINO_PET_FOREGROUND_Y=103;
function worldPetLane(x,privateLand=false){
 if(!Number.isFinite(x))return 0;
 if(privateLand)return DINO_PET_FOREGROUND_Y;
 const gap=(lo,hi)=>Math.max(lo-x,x-hi,0);
 const d=Math.min(gap(LAKE_WATER_LEFT,LAKE_WATER_RIGHT),gap(RIVER_LEFT-42,RIVER_RIGHT+42),gap(SHARED_PLAZA_MID-88,SHARED_PLAZA_MID+88));
 const t=Math.max(0,Math.min(1,d/166));
 return DINO_PET_FOREGROUND_Y*t*t*(3-2*t);
}
function dinoForegroundY(subject=player){
 if(!subject||homeInside)return 0;
 return worldPetLane(subject.x,!!plotReturn)*(subject===player?1:.73);
}
function outdoorLaneCameraCenter(scene,zoom){
 const h=scene.cameras.main.height,baseline=Math.max(h/(2*zoom),outdoorCameraCenterY(scene.scale.height,zoom));
 return baseline-(DINO_PET_FOREGROUND_Y-dinoForegroundY());
}
function syncOutdoorLaneCamera(scene){
 if(homeInside||!player?.active)return;
 const c=scene.cameras.main;
 const y=outdoorLaneCameraCenter(scene,c.zoom)-c.height*.5;
 if(Math.abs(c.scrollY-y)>.05)c.scrollY=y;
}
function enableRoadPetRendering(sprite,offsetFor=dinoForegroundY){
 for(const method of ['renderCanvas','renderWebGL']){
  const original=sprite[method];if(typeof original!=='function')continue;
  sprite[method]=function(...args){
   const offset=offsetFor(this);
   if(!offset)return original.apply(this,args);
   const y=this.y;this.y+=offset;
   try{return original.apply(this,args);}finally{this.y=y;}
  };
 }
}
function roadLimitBounds(scene){
 scene.cameras.main.setBounds(-ROAD_WORLD_LIMIT,-440,WORLD_W+2*ROAD_WORLD_LIMIT,GROUND_Y+880);
}
function roadProfiles(scene,side){
 const roads=scene.streetSides??={};
 return roads[side]??={side,houses:STREET_LOCALS[side].map(p=>({...p,local:true,x:roadX(side,p.distance)})),offered:new Set(),ball:null,near:null};
}
function snapshotRoad(path){
 return {side:path.side,placement:{...path.placement},offered:[...path.offered],
  neighbors:path.houses.filter(n=>!n.local).map(({obj,...p})=>p)};
}
function mountNeighborhoodTravel(scene,path){
 neighborhood=path;path.near=null;
 $('#game').classList.add('on-neighbor-street');
 notifyStreetPresence(true);syncStreetDoorControls(true);
}
function softRoadHandoff(scene,transfer){
 if(!scene?.game?.canvas||hiddenAt||reduceWindMotion(scene)){transfer();return;}
 const events=scene.game.events,source=scene.game.canvas,stage=$('#scene');
 let finished=false;
 const finish=(paint)=>{
  if(finished)return;finished=true;clearTimeout(timer);events.off('postrender',afterFrame);
  let hold=null;
  if(paint&&stage&&dinoFrameHasImage(source)){
   try{
    stage.querySelector('.road-handoff-frame')?.remove();
    hold=document.createElement('canvas');hold.width=source.width;hold.height=source.height;
    hold.className='road-handoff-frame';hold.setAttribute('aria-hidden','true');
    hold.getContext('2d').drawImage(source,0,0);stage.append(hold);
   }catch(_){hold?.remove();hold=null;}
  }
  try{transfer();}finally{
   if(hold){
    requestAnimationFrame(()=>requestAnimationFrame(()=>hold.classList.add('road-handoff-done')));
    setTimeout(()=>hold.remove(),325);
   }
  }
 };
 const afterFrame=()=>finish(true),timer=setTimeout(()=>finish(false),125);
 events.once('postrender',afterFrame);
}
function returnConnectedLand(edge=null,instant=false){
 const visit=liveMeetVisit,setup=visit?.terrain;if(!setup)return;
 if(visit.pending&&neighborhood?.side===setup.road.side){
  liveMeetVisit=null;liveMeetOrigin=null;worldMeetInvite=null;dinoMeetFocus=null;
  updateDinoMeetStatus('');connectLive(WORLD_LIVE_REQUEST,true);return;
 }
 if(!instant){
  if(visit.rollingOut)return;
  visit.rollingOut=true;
  softRoadHandoff(sceneRef,()=>{if(liveMeetVisit===visit)returnConnectedLand(edge,true);});return;
 }
 const road=setup.road,sign=roadSign(road.side);
 const crossed=edge===(sign===1?'right':'left');
 returnFromLiveMeet();
 if(!sceneRef||!player?.active)return;
 const path=roadProfiles(sceneRef,road.side);
 path.placement=road.placement;path.offered=new Set(road.offered);
 // Both exits lead back to the walk. The far exit continues beyond the neighbor.
 // Keep the latest roster; do not resurrect houses from a now-stale visit snapshot.
 const x=setup.border+(crossed?sign:-sign)*145;
 mountStreetScenery(sceneRef,x,true);
 setPlotScenePlacement(x,OUTDOOR_SPAWN_Y,false);
 player.setFlipX(crossed?sign<0:sign>0);
 mountNeighborhoodTravel(sceneRef,path);
}
async function offerConnectedLand(neighbor,path){
 if(neighborhood!==path||!neighbor||neighbor.local||neighbor.self||path.opening||liveMeetVisit||$('#plotVisitConfirm')?.hidden===false)return;
 path.opening=true;
 try{await enterFriendRefuge({...neighbor,id:neighbor.key},{road:path,border:neighbor.x,neighbor});}
 catch(e){if(neighborhood===path)streetNotice(streetError(e.message));}
 finally{if(neighborhood===path)path.opening=false;}
}
const ROAD_LAND_SPAN=1120, ROAD_LAND_FIRST=ROAD_LAND_SPAN/2;
function roadCrossingSlot(index,home){return ROAD_LAND_FIRST+ROAD_LAND_SPAN*(Math.abs(index-home)-1);}
function roadLandSide(slot,home){return slot>home?'right':'left';}
function roadLandOwnedCore(x){return Number.isFinite(x)&&x>=1030&&x<=2170;}
function roadLandSlotAt(x,home){
 const side=roadSide(x);if(!side||!Number.isSafeInteger(home))return null;
 return home+roadSign(side)*(1+Math.floor(roadDistance(side,x)/ROAD_LAND_SPAN));
}
function roadLandLocalX(fraction){return HOME_DOOR_X+(fraction-.5)*1140;}
function roadLandRemoteX(center,local){return center+(local-HOME_DOOR_X)/1140*ROAD_LAND_SPAN;}
function normalizeStreetHouses(data,path){
 const unique=new Set(),occupied=new Set(),lands=[];
 const own=data?.houses?.find(p=>p?.self===true)?.slot;
 const home=Number.isSafeInteger(own)?own:path.homeSlot;
 if(!Number.isSafeInteger(home)||home< -1||home>=128)return lands;
 for(const p of Array.isArray(data?.houses)?data.houses:[]){
  const slot=p?.slot;
  // The server assigns the same physical address to every player.
  // Never reuse a hidden address or invent a slot from this client's viewport.
  if(p?.self===true||slot===home||roadLandSide(slot,home)!==path.side||!/^[a-f0-9]{20}$/.test(p?.key??'')||unique.has(p.key)||lands.length>=30||
     !Number.isSafeInteger(slot)||slot<0||slot>=128||occupied.has(slot))continue;
  unique.add(p.key);occupied.add(slot);
  const distance=roadCrossingSlot(slot,home),verifiedLook=p.lookVerified!==false&&typeof p.shelter==='string'&&Object.hasOwn(SHELTER_TYPES,p.shelter);
  const look=verifiedLook?readShelter({type:p.shelter,palette:p.color,entry:p.entry,decor:p.decor,flag:p.flag,sign:p.sign}).appearance:null;
  lands.push({key:p.key,name:String(p.name||'Una mascota').replace(/[\p{Cc}\p{Cf}]/gu,' ').trim().slice(0,24)||'Una mascota',sex:p.sex,
   shelter:look?.type??null,palette:look?.palette??null,entry:look?.entry??null,decor:look?.decor??null,flag:look?.flag??'',sign:look?.sign??'',
   verifiedLook,tree:['sapling','young','mature'].includes(p.tree)?p.tree:null,self:false,friend:p.friend===true,canEnter:p.canEnter===true,canKnock:p.canKnock===true,petColor:/^#[a-f0-9]{6}$/i.test(p.petColor??"")?p.petColor:null,slot,distance,x:roadX(path.side,distance)});
 }
 return lands.sort((a,b)=>a.distance-b.distance);
}
function sharedRoadLands(path,scene=sceneRef){
 const roster=scene?.roadRoster;
 if(!path||liveRoom!==WORLD_LIVE_REQUEST||!liveRosterReady()||roster?.socket!==liveSocket||roster?.data?.ready!==true||
    Date.now()-(roster.at??0)>15000)return [];
 return path.houses.filter(p=>!p.local&&roster.authorized?.has(p.key));
}
function connectedRoadLotAt(x,scene=sceneRef){
 const side=roadSide(x);if(!side)return null;
 const slot=roadLandSlotAt(x,ownRoadLandSlot(scene));
 return sharedRoadLands(scene?.streetSides?.[side],scene).find(p=>p.slot===slot)??null;
}
function roadLandDirectorySlot(slot,scene=sceneRef){
 const home=ownRoadLandSlot(scene);
 if(!Number.isSafeInteger(slot)||slot<0||slot>=128||!Number.isSafeInteger(home)||slot===home)return null;
 return sharedRoadLands(scene?.streetSides?.[roadLandSide(slot,home)],scene).find(p=>p.slot===slot)??null;
}
function ownRoadLandSlot(scene=sceneRef){
 const raw=scene?.roadRoster?.data?.houses??scene?.landMap?.data?.houses;
 return Array.isArray(raw)?raw.find(p=>p.self===true)?.slot:null;
}
function remoteOwnLand(peer,scene=sceneRef){
 if(!peer?.friendId)return null;
 const left=sharedRoadLands(scene?.streetSides?.left,scene),right=sharedRoadLands(scene?.streetSides?.right,scene);
 return [...left,...right].find(p=>p.key===peer.friendId)??null;
}
function notifyStreetPresence(active){
 if(liveSocket?.readyState!==1||!liveSelf||liveRoom!==WORLD_LIVE_REQUEST)return;
 if(active&&neighborhood)neighborhood.socket=liveSocket;
}
function streetInviteQuery(){
 return typeof worldMeetInvite==='string'&&worldMeetInvite?'?world_invite='+encodeURIComponent(worldMeetInvite):'';
}
function loadStreetNeighbors(scene,path){
 if(!capuOnlineAccount()||path.loading||Date.now()<(path.nextRefresh??0))return;
 path.nextRefresh=Date.now()+5500;
 const roster=scene.roadRoster??={};
 const now=Date.now();
 if(!roster.pending&&(now-(roster.at??0)>4000||roster.socket!==liveSocket)){
  if(roster.socket!==liveSocket){roster.data=null;roster.authorized=null;roster.at=0;}  roster.socket=liveSocket;
  const requestedSocket=liveSocket,generation=roster.routeGeneration??0;
  roster.pending=socialApi('/api/world/neighborhood?layout=shared'+streetInviteQuery().replace('?','&')).then(data=>{
   if(requestedSocket!==liveSocket||(roster.routeGeneration??0)!==generation)return null;
   if(data?.ready!==true)return null;
    roster.at=Date.now();roster.data=data;roster.authorized=new Set(Array.isArray(data?.houses)?data.houses.map(h=>h?.key):[]);return data;
  }).finally(()=>{roster.pending=null;});
 }
 path.loading=(roster.pending??Promise.resolve(roster.data)).then(data=>{
  if(!data)return;
  if(scene!==sceneRef||liveMeetVisit&&!liveMeetVisit.roadAccess)return;
  if(data?.ready===false){path.nextRefresh=Date.now()+2400;return;}
  // Do not move signposts out from under the player during a conversation or a quote.
  if(path.opening||$('#plotVisitConfirm')?.hidden===false||neighborhoodMailbox||roadChallenge&&neighborhood===path){path.nextRefresh=Date.now()+3500;return;}
  applyStreetRoster(scene,path,data);
 }).catch(()=>{}).finally(()=>{path.loading=null;});
}
function applyStreetRoster(scene,path,data){
  const own=data.houses?.find(p=>p.self===true)?.slot;if(Number.isSafeInteger(own))path.homeSlot=own;
  const remote=normalizeStreetHouses(data,path);
  const prevFront=path.lotFrontage??0;
  path.lotFrontage=remote.length?Math.max(...remote.map(p=>p.distance))+ROAD_LAND_FIRST:0;
  if(prevFront!==path.lotFrontage)scene.roadRosterChanged=path.side;
  const trip=scene.destinationRoute;
  if(trip?.landSide===path.side){
   const next=remote.find(land=>land.key===trip.landKey);
   if(!next){setMapRoute(null);toast('Esta tierra ya no está conectada.');}
   else if(next.x!==trip.x){scene.mapRoute=next.x;trip.x=next.x;}
  }
  if(!remote.length)path.nextRefresh=Date.now()+3300;
  const sig=remote.map(p=>JSON.stringify([p.key,p.name,p.sex,p.distance,p.shelter,p.palette,p.entry,p.decor,p.flag,p.sign,p.tree,p.verifiedLook,p.canEnter,p.canKnock,p.petColor])).join('|');
  if(path.rosterSig===sig)return;
  path.rosterSig=sig;
  path.houses=[...path.houses.filter(p=>p.local),...remote];path.playerHomes=remote.length;
  scene.roadRosterChanged=path.side;
  if(neighborhood===path)syncStreetDoorControls(true);
}
let outsideNavigation=0;
function clearMeetNavigation(){
 closePlotConfirm();closeGuestNote();closeStreetMailbox();
 liveMeetOrigin=null;dinoMeetFocus=null;updateDinoMeetStatus('');
}
function directOutdoorPosition(x,{rejoin=false}={}){
 const scene=sceneRef;if(!scene||!player?.active)return;
 const faceLeft=x<logicalRoadX();
 exitParcelView(scene,true);if(neighborhood)leaveNeighborhood();
 setPlotScenePlacement(x,OUTDOOR_SPAWN_Y,false);
 player.setFlipX(faceLeft);savedWorldX=x;homeReturnX=HOME_DOOR_X;scene.quietLandingX=x;markDinoPlacement();
 scene.sendHomeAnchor=x===HOME_DOOR_X;lastWhisperMove=0;
 if(!rejoin&&liveRosterReady()&&liveRoom===WORLD_LIVE_REQUEST)
  sendPlazaGame({type:'country_route_arrive',x,facing:faceLeft});
 syncWalkingRoad(scene);syncParcelView(scene);updateShelterButton(player.x);
 saveProgress();
 if(rejoin&&capuOnlineAccount()&&onlineRegistered)connectLive(WORLD_LIVE_REQUEST,true);
}
async function goToPublicExterior(p,status=onlineMeetNotice,source='social'){
 const key=[p?.friendId,p?.id,p?.key].find(v=>/^[a-f0-9]{20}$/i.test(v??''))?.toLowerCase(),scene=sceneRef;
 if(!/^[a-f0-9]{20}$/.test(key??'')||!scene||!player?.active){status('Esa mascota no está disponible.');return;}
 if(!capuOnlineAccount()){status('Conecta tu cuenta de CapuRex para visitar otras Tierras.');return;}
 const trip=++outsideNavigation;
 const active=()=>trip===outsideNavigation&&scene===sceneRef&&(source==='map'?$('#dinoDestinations')?.hidden===false&&$('#dinoMapTravel')?.hidden===false:$('#socialHub')?.hidden===false&&$('#playersSocialPanel')?.hidden===false);
 status('Buscando el camino a la Tierra de '+(p.name||'esa mascota')+'…');
 try{
  if(!onlineRegistered&&!await ensureOnlineRegistration(true)){if(active())status('No se pudo conectar tu partida. Vuelve a intentarlo.');return;}
  if(!active())return;
  if(liveMeetVisit||guestShelter||plotReturn||liveRoom!==WORLD_LIVE_REQUEST){
   // Verify the exact selected address before abandoning a current visit.
   const directory=await socialApi('/api/world/neighborhood?layout=directory&target='+encodeURIComponent(key)+streetInviteQuery().replace('?','&'));
   if(!active())return;
   if(directory?.ready!==true||!directory.houses?.some(h=>h?.key===key&&h.self!==true&&Number.isInteger(h.slot))){
    status('Esa Tierra no está conectada o no está abierta en este mundo. No te he movido a otra Tierra.');return;
   }
   returnFromLiveMeet(true,true);
  }
  else if(!liveRosterReady())connectLive(WORLD_LIVE_REQUEST);
  let fresh=null,socket=null,target=null,available=false;
  for(let i=0;i<18&&active();i++){
   if(liveRoom===WORLD_LIVE_REQUEST&&liveRosterReady()&&!liveMeetVisit&&!guestShelter&&!plotReturn){
    socket=liveSocket;
    fresh=await socialApi('/api/world/neighborhood?layout=shared&target='+encodeURIComponent(key)+streetInviteQuery().replace('?','&'));
    if(!active())return;
    if(socket===liveSocket&&fresh?.ready===true&&Array.isArray(fresh.houses)){
     const own=fresh.houses.find(h=>h?.self===true&&Number.isInteger(h.slot)&&h.slot>=0&&h.slot<128);
     const hit=fresh.houses.find(h=>h?.key===key&&h.self!==true&&Number.isInteger(h.slot)&&h.slot>=0&&h.slot<128);
     available=!!own;
     if(own&&hit&&own.slot!==hit.slot&&fresh.houses.filter(h=>h?.slot===hit.slot).length===1){
      target=hit;break;
     }
    }
   }
   await new Promise(resolve=>setTimeout(resolve,300));
  }
  if(!active())return;
  if(socket!==liveSocket||!available){status('Todavía no pude conectar con el camino. Vuelve a tocar «Visitar Tierra».');return;}
  if(!target){status('Esa Tierra no está conectada o no está abierta en este mundo. No te he movido a otra Tierra.');return;}
  clearMeetNavigation();
  const roster=scene.roadRoster??={};
  roster.routeGeneration=(roster.routeGeneration??0)+1;
  Object.assign(roster,{at:Date.now(),socket,data:fresh,authorized:new Set(fresh.houses.map(h=>h.key))});
  const paths=['left','right'].map(side=>roadProfiles(scene,side));
  for(const path of paths)applyStreetRoster(scene,path,fresh);
  const destination=paths.flatMap(path=>sharedRoadLands(path,scene)).find(l=>l.key===key&&l.slot===target.slot);
  if(!destination){status('Su Tierra todavía no tiene un punto en el camino. Vuelve a intentarlo.');return;}
  directOutdoorPosition(destination.x);
  const arrived=connectedRoadLotAt(logicalRoadX(),scene);
  if(arrived?.key!==key){status('No pude confirmar la llegada a la Tierra elegida.');return;}
  status('');closeSocialHub();closeDinoDestinations(false);
  toast('📍 Tierra de '+arrived.name+'.');
 }catch(_){if(active())status('No pude abrir el camino ahora. Vuelve a intentarlo.');}
}
// The road keeps its exact address and socket. At a player's doorstep render
// the actual Valley scene where the owner stands, instead of a roadside replica.
const PARCEL_VIEW_HALF=374;
function logicalRoadX(x=player?.x,scene=sceneRef){
 const view=scene?.parcelView;
 return view&&!homeInside?roadLandRemoteX(view.land.x,x):x;
}
function placeParcelViewX(scene,x){
 const vx=player.body.velocity.x,vy=player.body.velocity.y,y=player.y;
 player.body.reset(x,y);player.setPosition(x,y).setVelocity(vx,vy);
 scene.lastSceneryLeft=Infinity;followDinoOutdoors(scene);
}
function exitParcelView(scene=sceneRef,restore=true){
 if(!scene?.parcelView)return;
 const raw=logicalRoadX(player?.x,scene);scene.parcelView=null;
 if(restore&&player?.active&&!homeInside&&Number.isFinite(raw))placeParcelViewX(scene,raw);
 refreshSceneShelter(scene);
}
function syncParcelView(scene){
 if(homeInside||plotReturn||liveMeetVisit||!liveRosterReady()||liveRoom!==WORLD_LIVE_REQUEST){
  if(scene.parcelView&&(!liveMeetVisit&&!plotReturn&&!homeInside)&&liveRoom===WORLD_LIVE_REQUEST&&!liveReplaced)return;
  exitParcelView(scene,!homeInside&&!plotReturn);
  return;
 }
 const current=scene.parcelView,raw=logicalRoadX(player.x,scene);
 if(current){
  const fresh=connectedRoadLotAt(raw,scene);
  if(!fresh||fresh.key!==current.land.key||Math.abs(raw-fresh.x)>PARCEL_VIEW_HALF+25||!fresh.verifiedLook){exitParcelView(scene,true);return;}
  if(current.land!==fresh){current.land=fresh;refreshSceneShelter(scene);}return;
 }
 if(!neighborhood||neighborhood.opening)return;
 const land=connectedRoadLotAt(raw,scene);
 if(!land?.verifiedLook||Math.abs(raw-land.x)>PARCEL_VIEW_HALF)return;
 scene.parcelView={land};
 const fraction=.5+(raw-land.x)/ROAD_LAND_SPAN;
 placeParcelViewX(scene,roadLandLocalX(fraction));refreshSceneShelter(scene);
}
function syncWalkingRoad(scene){
 const x=logicalRoadX(player.x,scene);
 // The next ground pieces are ready before the player reaches the boundary.
 if(!homeInside&&!plotReturn)mountStreetScenery(scene,x);
 if(homeInside||plotReturn){if(neighborhood)leaveNeighborhood();return;}
 const side=roadSide(x);
 if(!side){if(neighborhood&&!liveMeetVisit?.pending)leaveNeighborhood();return;}
 if(worldMeetInvite&&liveMeetOrigin?.pending)return;
 if(liveMeetVisit){
  if(liveMeetVisit.pending)return;
  if(activeConnectedLand()&&roadDistance(side,x)>26){returnConnectedLand(side);return;}
  if(!activeConnectedLand()&&!liveMeetVisit.roadAccess){const edge=roadX(side,-1);player.setX(edge).setVelocityX(0).setAccelerationX(0);if(player.body)player.body.position.x+=edge-x;}
  if(!liveMeetVisit.roadAccess)return;
 }
 if(neighborhood?.side===side)return;
 if(neighborhood)leaveNeighborhood();
 const path=roadProfiles(scene,side);
 path.placement={...dinoPlacementSnapshot(),worldX:roadX(side,-NEIGHBOR_SAFE_EDGE)};
 path.offered=new Set();
 mountNeighborhoodTravel(scene,path);
}
function leaveNeighborhood(){
 closeRoadChallenge(false);
 const path=neighborhood,scene=sceneRef;if(!path||!scene)return;
 stopStreetBall(path);notifyStreetPresence(false);neighborhood=null;closeStreetMailbox();
 updateNearbyInteractionHint(scene,scene.time.now);
 $('#game').classList.remove('on-neighbor-street');$('#neighborStreetActions').hidden=true;
 if($('#neighborLine').dataset.street==='true'){$('#neighborLine').hidden=true;delete $('#neighborLine').dataset.street;}
 $('#zone').disabled=false;
 lastHud=scene.time.now;lastSave=scene.time.now;
}
function mountStreetScenery(scene,x,force=false){
 const sides=scene.roadChunks??=new Map(),ridges=scene.roadRidges??=new Map(),gateViews=scene.roadGateViews??=new Map();
 const needed=new Set(),hills=new Set(),gates=new Set();
 const bucket=Math.floor(x/96),clock=scene.time.now;
 if(!force&&!scene.roadRosterChanged&&scene.roadStreamBucket===bucket&&clock<(scene.roadNextDraw??0))return;
 scene.roadStreamBucket=bucket;scene.roadNextDraw=clock+220;
 for(const side of ['left','right']){
  const d=roadDistance(side,x);
  if(d<-(ROAD_DRAW_AHEAD+700))continue;
  const path=roadProfiles(scene,side);
  if(!liveMeetVisit&&d>-(ROAD_DRAW_AHEAD-200))loadStreetNeighbors(scene,path);
  const biome=side==='left'?0:4;
  const frontage=path.lotFrontage??0;
  const from=Math.max(0,Math.floor((d-ROAD_DRAW_AHEAD)/ROAD_CHUNK));
  const to=Math.max(0,Math.floor((d+ROAD_DRAW_AHEAD)/ROAD_CHUNK));
  for(let i=from;i<=to;i++){
   const k=side+':'+i+':'+frontage;needed.add(k);
   if(!sides.has(k))sides.set(k,paintStreetChunk(scene,path,i,biome));
  }
  for(const p of sharedRoadLands(path,scene))if(Math.abs(p.distance-d)<ROAD_DRAW_AHEAD+ROAD_LAND_SPAN*.5){
   const key=[side,p.key,p.distance,p.name,p.shelter,p.palette,p.entry,p.decor,p.flag,p.sign,p.tree,p.verifiedLook].join(':');gates.add(key);
   if(!gateViews.has(key))gateViews.set(key,paintRoadCrossing(scene,p));
  }
  for(const [layer,speed] of [.16,.33,.56].entries()){
   const baseline=Math.ceil((WORLD_W*speed+1050)/700);
   const target=Math.floor((x*speed+100)/700);
   for(let i=target-3;i<=target+3;i++){
    if(side==='left'?i>=0:i<=baseline)continue;
    const k=layer+':'+i;hills.add(k);
    if(!ridges.has(k))ridges.set(k,scene.add.image(i*700-100,GROUND_Y-100+(layer===2?10:0),'dm-ridge-'+biome+'-'+layer)
     .setScrollFactor(speed,1).setDepth(-8+layer).setName('street-valley-ridge'));
   }
  }
 }
 for(const [key,chunk] of sides)if(!needed.has(key)){removeRoadChunk(chunk);sides.delete(key);}
 for(const [key,obj] of ridges)if(!hills.has(key)){obj.destroy();ridges.delete(key);}
 for(const [key,obj] of gateViews)if(!gates.has(key)){obj.destroy();gateViews.delete(key);}
 if(scene.roadRosterChanged!=null)scene.roadRosterChanged=null;
 for(const c of sides.values())for(const [plant,amount] of c.foliage)plant.setRotation(lighterDinoEffects()||reduceWindMotion(scene)?0:windAlongTrail(localWeather,worldWeatherClock(),plant.x)*amount);
}
function paintRoadCrossing(scene,p){
 const g=scene.add.container(p.x,GROUND_Y).setDepth(1.43).setName('street-player-land');
 const section=scene.add.graphics().setName('street-land-strip'),half=ROAD_LAND_SPAN*.5;
 const fill=(color,alpha=1)=>section.fillStyle(color,alpha);
 const oval=(color,x,y,w,h,alpha=1)=>{fill(color,alpha);section.fillEllipse(x,y,w,h);};
 const rect=(color,x,y,w,h,alpha=1)=>{fill(color,alpha);section.fillRect(x,y,w,h);};
 const line=(color,w,x,y,xx,yy,alpha=1)=>{section.lineStyle(w,color,alpha);section.lineBetween(x,y,xx,yy);};
 const gardens={forest:[0x8da96b,0xb7bd7d,0x597c60],sand:[0xbdaa71,0xe1c48b,0x99805d],moon:[0x869682,0xb7b092,0x668986]};
 const [grass,light,dark]=gardens[p.palette]??gardens.forest;
 // Each land is one full strip: edges meet, the lower walking lane stays completely open.
 rect(grass,-half,-37,ROAD_LAND_SPAN,42,.66);
 rect(light,-half,-1,ROAD_LAND_SPAN,5,.65);
 oval(dark,0,-12,299,30,.43);oval(light,0,-13,272,18,.44);
 for(let i=0;i<20;i++){
  const x=-half+9+(i*79)%323,y=-32+(i*19)%27;
  oval(i%2?dark:light,x,y,3+i%3*2,2+i%3,.64);
 }
 for(const side of [-1,1]){
  const x=half*side;
  rect(0x536d58,x-2,-63,4,43,.73);rect(0x9dab87,x-1,-61,2,36,.94);
  oval(0x5a6959,x,-64,10,7);oval(0xbab78f,x-1,-66,6,3,.94);
  for(const j of [1,2,3]){
   const u=side*(half-j*11);
   line(dark,1.35,u,-11,u+side*2,-25-j%2*4,.94);
   oval(light,u+side*2,-25-j%2*4,7,5,.83);
  }
  for(const y of [-49,-37])line(dark,2,x-side*39,y,x,y-2,.67);
 }
 // The land has its own garden from A to B; do not paint another building or
 // street venue inside it. The walking lane itself is still continuous.
 for(const x of [-half+54,half-54]){
  oval(dark,x,-12,74,16,.6);rect(0x736047,x-7,-69,14,57,.9);
  oval(0x5b8063,x,-76,78,56);oval(0x8daa77,x-11,-86,54,39);
 }
 oval(0x536e62,-319,-21,156,38,.85);oval(0x7ab5a8,-319,-24,139,28,.95);oval(0xb8ded0,-325,-28,95,11,.56);
 for(const x of [-226,-198,197,225,279,332]){
  oval(dark,x,-9,45,11,.58);oval(light,x,-18,41,20,.89);
  oval(x%2?0xfbe9ae:0xe9aa97,x-4,-23,7,5,.9);
 }
 if(p.tree){
  const treeScale=p.tree==='mature'?1:p.tree==='young'?.68:.38;
  rect(0x7f6249,316-8*treeScale,-22-82*treeScale,16*treeScale,82*treeScale);
  oval(0x577d53,316,-16-95*treeScale,116*treeScale,70*treeScale);
  oval(0x9cba78,308,-26-98*treeScale,89*treeScale,52*treeScale);
 }
 g.add(section);
 g.add(scene.add.text(0,-29,p.self?'Mi tierra':'Tierra de '+p.name,{fontFamily:'system-ui,sans-serif',fontSize:'16px',fontStyle:'bold',color:'#fff5da',stroke:'#273d2f',strokeThickness:4,align:'center',wordWrap:{width:267}}).setOrigin(.5,1).setName('street-owner-sign'));
 // An unavailable or unverified appearance never gets replaced with an invented home.
 if(!p.verifiedLook)return g;
 const look=readShelter({type:p.shelter,palette:p.palette,entry:p.entry,decor:p.decor,flag:p.flag,sign:p.sign}).appearance;
 const key='street-facade-183-'+[look.type,look.palette,look.entry,look.decor,look.flag,encodeURIComponent(look.sign)].join('-');
 if(!scene.textures.exists(key)){const tex=scene.textures.createCanvas(key,340,270);paintShelterOutside(tex.getContext(),look);tex.refresh();}
 const refs=scene.roadFacadeRefs??=new Map();
 refs.set(key,(refs.get(key)??0)+1);
 const house=scene.add.image(0,-103,key).setScale(.9).setName('street-player-exterior-'+look.type);
 g.add(house);
 g.once('destroy',()=>{
  const count=(refs.get(key)??1)-1;
  if(count>0)refs.set(key,count);
  else {refs.delete(key);if(scene.textures.exists(key))scene.textures.remove(key);}
 });
 return g;
}
function removeRoadChunk(chunk){
 for(const obj of chunk.items)obj.destroy();
 for(const h of chunk.homes)if(!h.obj?.active)h.obj=null;
}
const STREET_LANDMARKS=Object.freeze({
 left:Object.freeze([{kind:'park',x:790,title:'Parque de los Helechos'},
  {kind:'memorial',x:1330,title:'Jardín de la Memoria'}, {kind:'butterfly',x:1820,title:'Jardín de Mariposas'}, {kind:'return',x:2160,title:'Vuelta al valle'}]),
 right:Object.freeze([{kind:'gym',x:805,title:'Gimnasio de Troncos'},
  {kind:'water',x:1380,title:'Parque del Agua'}, {kind:'picnic',x:1820,title:'Merendero del Roble'}, {kind:'return',x:2160,title:'Vuelta al valle'}])
});
function streetLandmarksFor(path){
 const frontage=path?.lotFrontage??0;
 if(path.landmarkFrontage!==frontage){
  path.landmarkFrontage=frontage;
  path.activeLandmarks=(STREET_LANDMARKS[path.side]??[]).map(p=>({...p,baseX:p.x,x:p.x+frontage}));
 }
 return path.activeLandmarks??[];
}
let roadChallenge=null;
function nearestRoadChallenge(kind){
 const scene=sceneRef,street=neighborhood;
 if(!scene||!street||!player?.active||homeInside||plotReturn||scene.parcelView||isSleeping||liveMeetVisit||
   hiddenAt||street.ball||street.opening||(kind==='butterfly'?street.side!=='left':street.side!=='right'))return null;
 const spot=streetLandmarkNear(street,logicalRoadX(player.x,scene));
 return spot?.kind===kind?spot:null;
}
function renderRoadChallengeMissions(){
 const box=$('#dinoRoadMissions');if(!box||$('#dinoMissionsPanel')?.hidden!==false)return;
 const records=readRoadChallengeAlbum(careMemory.roadChallengeAlbum),day=postcardDay();
 for(const el of box.querySelectorAll('button[data-road-challenge]')){
  const kind=el.dataset.roadChallenge,here=!!nearestRoadChallenge(kind),record=records.find(r=>r[0]===day&&r[1]===kind);
  const title=here?(record?'Repetir':'Jugar'):'Ir →';
  if(el.textContent!==title)el.textContent=title;
  el.disabled=!!(plotReturn||guestShelter||liveMeetVisit);
  const status=el.parentElement.querySelector('small'),label=(record?'✓ Completado hoy · ':'')+dinoDestination(ROAD_CHALLENGES[kind].place).title;
  if(status.textContent!==label)status.textContent=label;
  el.setAttribute('aria-label',title+': '+ROAD_CHALLENGES[kind].name);
 }
}
function goToRoadChallenge(kind){
 const def=ROAD_CHALLENGES[kind];if(!def||!sceneRef||!player?.active||plotReturn||liveMeetVisit||guestShelter)return;
 if(isSleeping){toast('🌙 Despierta a Dino antes de salir.');return;}
 closeDailyMissions();
 if(nearestRoadChallenge(kind)){openRoadChallenge(kind);return;}
 const place=postcardTarget(def.place);
 if(place)travelToDinoSpot(place,place.title);
}
function cancelRoadChallengeTimer(run){
 if(!run)return;
 cancelAnimationFrame(run.raf??0);clearTimeout(run.timer);run.raf=0;run.timer=null;
}
function closeRoadChallenge(restore=true){
 const run=roadChallenge;if(!run)return;
 roadChallenge=null;cancelRoadChallengeTimer(run);
 const panel=$('#dinoRoadChallenge');panel.hidden=true;
 if(run.scene===sceneRef&&run.beat&&sceneRef.careBeatUntil===run.beat)sceneRef.careBeatUntil=0;
 if(restore){
  const button=run.focus?.isConnected&&!panel.contains(run.focus)&&run.focus.getClientRects().length?run.focus:$('#zone');
  button?.focus({preventScroll:true});
 }
 syncTelegramBackButton();
}
function roadChallengeValid(run){
 if(roadChallenge!==run||run.scene!==sceneRef||!nearestRoadChallenge(run.kind)){
  if(roadChallenge===run)closeRoadChallenge(false);
  return false;
 }
 return true;
}
function openRoadChallenge(kind){
 const def=ROAD_CHALLENGES[kind];
 if(!def||!nearestRoadChallenge(kind))return;
 if(roadChallenge)return;
 if(kind==='gym'&&(petLife.sick||meters.energy<22||meters.thirst<22)){toast('💚 Dino necesita un poco de cuidado antes de saltar.');return;}
 stopDinoReunion();stopStreetBall(neighborhood);removeScooter();clearDinoOffer();cancelNeighborGame();notePetInteraction();
 const panel=$('#dinoRoadChallenge'),focus=document.activeElement;
 if(!panel)return;
 const run={kind,scene:sceneRef,focus,state:'intro',score:0,round:0,at:0,progress:0,startAt:0,practice:false};
 // Stay at the venue while the modal is open, but do not alter needs or charge for playing.
 beginCareBeat(3600000);run.beat=sceneRef.careBeatUntil;roadChallenge=run;
 panel.dataset.kind=kind;panel.hidden=false;
 $('#dinoRoadTitle').textContent=def.icon+' '+def.name;$('#dinoRoadHow').textContent=def.detail;
 $('#dinoRoadGym').hidden=kind!=='gym';$('#dinoRoadGarden').hidden=kind!=='butterfly';$('#dinoRoadWater').hidden=kind!=='water';
 $('#dinoRoadPractice').checked=window.matchMedia?.('(prefers-reduced-motion: reduce)').matches===true;
 if(kind==='water'){run.round=readWaterCheckpoint(careMemory.roadWaterCheckpoint);run.score=run.round;}
 paintRoadChallenge(run);
 syncTelegramBackButton();$('#dinoRoadStart').focus({preventScroll:true});
}
function paintRoadChallenge(run){
 const intro=run.state==='intro',result=run.state==='result',isGym=run.kind==='gym',isWater=run.kind==='water';
 const start=$('#dinoRoadStart');start.hidden=!intro&&!result;start.textContent=result?'Volver a jugar':intro&&run.kind==='water'&&run.round?'Continuar desde el circuito '+(run.round+1):'Empezar';
 $('#dinoRoadPracticeRow').hidden=!isGym||!intro&&!result;
 $('#dinoRoadJump').hidden=!isGym||intro||result;
 $('#dinoRoadBar').hidden=!isGym||intro||result||run.practice;
 $('#dinoRoadLook').hidden=isGym||run.state!=='recall';
 const board=$('#dinoRoadFlowers');board.hidden=isGym||intro||result;
 const progress=isGym?'Aciertos: '+run.score+' · Saltos: '+run.round+'/4':isWater?'Charcas llenas: '+run.round+'/3':'Rondas superadas: '+run.round+'/3';
 $('#dinoRoadProgress').textContent=progress;
 $('#dinoRoadStatus').textContent=run.message??(intro?'¿Listos?':'');
 if(isWater)paintWaterBoard(run);
 if(run.kind==='butterfly'){
  const step=run.cursor??0,show=run.state==='look',visible=show?run.sequence?.[run.preview??0]:-1;
  for(const b of board.querySelectorAll('button')){
   const i=+b.dataset.streetFlower;
   b.disabled=run.state!=='recall';
   b.dataset.found=String(!show&&run.sequence?.slice(0,step).includes(i));b.dataset.glowing=String(i===visible);
   b.textContent=i===visible?'🦋':!show&&run.sequence?.slice(0,step).includes(i)?'🌸':'🌿';
  }
 }
}
function beginRoadChallenge(){
 const run=roadChallenge;if(!run||!['intro','result'].includes(run.state)||!roadChallengeValid(run))return;
 cancelRoadChallengeTimer(run);
 run.score=0;run.round=0;run.cursor=0;run.message=null;
 if(run.kind==='gym'){
  run.practice=$('#dinoRoadPractice').checked;run.state='jump';run.startAt=performance.now();run.cooldown=0;
  run.message=run.practice?'Practica los saltos a tu ritmo, sin mirar el marcador.':'Toca Saltar cuando el marcador esté en verde.';
  function draw(now){
   if(!roadChallengeValid(run)||run.state!=='jump'||run.practice)return;
   run.progress=roadGymMeter(now-run.startAt,run.round);
   $('#dinoRoadBar').style.setProperty('--road-dot',(run.progress*100).toFixed(2)+'%');
   run.raf=requestAnimationFrame(draw);
  }
  if(!run.practice)run.raf=requestAnimationFrame(draw);
  paintRoadChallenge(run);$('#dinoRoadJump').focus({preventScroll:true});
 }else if(run.kind==='water'){
  run.round=readWaterCheckpoint(careMemory.roadWaterCheckpoint);run.score=run.round;beginWaterBoard(run);
 }else newRoadFlowerRound(run);
}
function roadGymJump(){
 const run=roadChallenge,now=performance.now();
 if(!run||run.kind!=='gym'||run.state!=='jump'||!roadChallengeValid(run)||now<run.cooldown)return;
 const hit=run.practice||roadGymHit(roadGymMeter(now-run.startAt,run.round));
 run.round++;run.score+=Number(hit);run.cooldown=now+340;run.startAt=now;
 if(hit){specialAnim='dino-play';specialAnimUntil=Date.now()+420;player.setVelocityY(-275);showPetThought('✨');}
 if(run.round===4){finishRoadChallenge(run,run.score>=3);return;}
 run.message=hit?'¡Buen salto!':'Ese quedó atrás. Prueba con el siguiente.';
 paintRoadChallenge(run);
}
function newRoadFlowerRound(run){
 run.sequence=roadFlowerSequence(run.round+2);watchRoadFlowers(run);
}
function watchRoadFlowers(run=roadChallenge){
 if(!run||run.kind!=='butterfly'||!roadChallengeValid(run)||!run.sequence)return;
 cancelRoadChallengeTimer(run);run.state='look';run.cursor=0;run.preview=0;
 function reveal(){
  if(!roadChallengeValid(run))return;
  if(run.preview>=run.sequence.length){
   run.state='recall';run.message='Ahora toca las flores en ese orden.';paintRoadChallenge(run);
   $('#dinoRoadFlowers button')?.focus({preventScroll:true});return;
  }
  run.message='Mira la flor '+(run.preview+1)+' de '+run.sequence.length+' (fila '+(1+Math.floor(run.sequence[run.preview]/3))+', columna '+(1+run.sequence[run.preview]%3)+').';paintRoadChallenge(run);
  run.timer=setTimeout(()=>{
   if(!roadChallengeValid(run))return;
   const i=run.preview;run.preview=-1;paintRoadChallenge(run);
   run.timer=setTimeout(()=>{run.preview=i+1;reveal();},190);
  },run.sequence.length<4?930:820);
 }
 reveal();
}
function chooseRoadFlower(i){
 const run=roadChallenge;
 if(!run||run.kind!=='butterfly'||run.state!=='recall'||!roadChallengeValid(run))return;
 if(i!==run.sequence[run.cursor]){
  run.cursor=0;run.message='Ese no era el orden. Puedes volver a mirar, sin perder la ronda.';paintRoadChallenge(run);return;
 }
 run.cursor++;
 if(run.cursor<run.sequence.length){run.message='Vas bien. Busca la siguiente flor.';paintRoadChallenge(run);return;}
 run.round++;run.score=run.round;showPetThought('🦋');
 if(run.round===3){finishRoadChallenge(run,true);return;}
 run.state='look';run.preview=-1;run.message='¡Ronda superada! Vamos con una más.';paintRoadChallenge(run);
 run.timer=setTimeout(()=>{if(roadChallengeValid(run))newRoadFlowerRound(run);},720);
}
function finishRoadChallenge(run,success){
 if(!roadChallengeValid(run))return;
 cancelRoadChallengeTimer(run);
 run.state='result';run.message=success?'¡Reto completado! Se guarda en Recuerdos.':'Necesitas acertar 3 saltos. Puedes volver a intentarlo.';
 if(success){
  const day=postcardDay(),prior=readRoadChallengeAlbum(careMemory.roadChallengeAlbum,day);
  careMemory={...careMemory,roadDiscoveries:(careMemory.roadDiscoveries??0)|roadDiscoveryBit(run.kind)|prior.reduce((bits,r)=>bits|roadDiscoveryBit(r[1]),0),roadChallengeAlbum:readRoadChallengeAlbum([...prior,[day,run.kind,run.score]],day)};
  if(!prior.some(r=>r[0]===day&&r[1]===run.kind))showPetThought('🏅');
  saveProgress();renderDinoAlbum();
 }
 paintRoadChallenge(run);$('#dinoRoadStart')?.focus({preventScroll:true});
}
function bindRoadChallenges(){
 bindWaterChallenge();
 $('#dinoRoadClose')?.addEventListener('click',()=>closeRoadChallenge());
 $('#dinoRoadStart')?.addEventListener('click',beginRoadChallenge);
 $('#dinoRoadJump')?.addEventListener('click',roadGymJump);
 $('#dinoRoadLook')?.addEventListener('click',()=>watchRoadFlowers());
 $('#dinoRoadChallenge')?.addEventListener('click',e=>{if(e.target.id==='dinoRoadChallenge')closeRoadChallenge();});
 $('#dinoRoadMissions')?.addEventListener('click',e=>{const b=e.target.closest('button[data-road-challenge]');if(b&&!b.disabled)goToRoadChallenge(b.dataset.roadChallenge);});
 const board=$('#dinoRoadFlowers');
 for(let i=0;board&&i<9;i++){
  const b=document.createElement('button');b.type='button';b.dataset.streetFlower=String(i);
  b.setAttribute('aria-label','Flor, fila '+(1+Math.floor(i/3))+', columna '+(1+i%3));b.textContent='🌿';board.append(b);
 }
 board?.addEventListener('click',e=>{const b=e.target.closest('button[data-street-flower]');if(b&&!b.disabled)chooseRoadFlower(Number(b.dataset.streetFlower));});
}

function readWaterCheckpoint(value){return Number.isInteger(value)&&value>=1&&value<=2?value:0;}
function waterPipeFeedback(board){
 const flow=waterPipeFlow(board);
 if(!flow.inlet)return 'Gira la primera pieza hasta conectarla a la fuente.';
 if(!flow.wet.includes(8))return 'Sigue uniendo los canales hasta que el agua llegue a la última pieza.';
 if(!flow.outlet)return 'El agua ya llegó al final. Gira la última pieza para conectarla con la charca.';
 return '✓ Agua en la charca.';
}
function updateWaterPipeIndicators(run,flow){
 const wrap=$('#dinoWaterPuzzle');
 wrap.dataset.source=String(!!flow.inlet);
 wrap.dataset.exit=String(!!flow.outlet);
 wrap.dataset.full=String(!!flow.solved);
 const status=$('#dinoWaterProgressHelp');
 if(status)status.textContent=run.state==='result'?'✓ Tres charcas llenas.':run.state==='pipe-win'?'✓ Circuito '+run.round+' de 3 completado.':waterPipeFeedback(run.waterBoard);
}

function beginWaterBoard(run){
 if(!roadChallengeValid(run))return;
 run.waterStart=newWaterBoard(run.round);run.waterBoard=[...run.waterStart];run.state='pipes';
 run.message='Gira los canales para llevar el agua de la fuente a la charca.';
 paintRoadChallenge(run);$('#dinoWaterBoard button')?.focus({preventScroll:true});
}
function paintWaterBoard(run){
 const play=run.state==='pipes',linked=run.state==='pipe-win',open=play||linked||run.state==='result'&&waterPipeFlow(run.waterBoard).solved;
 $("#dinoRoadWaterDrink").hidden=run.state!=="intro"&&run.state!=="result";
 $('#dinoWaterPuzzle').hidden=!open;$('#dinoWaterNext').hidden=!linked;
 $('#dinoWaterReset').hidden=!play;
 let water={wet:[],solved:false};
 if(run.waterBoard)water=waterPipeFlow(run.waterBoard);
 updateWaterPipeIndicators(run,water);
 for(const btn of $('#dinoWaterBoard').querySelectorAll('button')){
  const i=+btn.dataset.waterTile,mask=run.waterBoard?.[i]??0,wet=water.wet.includes(i);
  btn.dataset.wet=String(wet);btn.disabled=!play;
  const [a,b]=WATER_PIPE_ARMS.filter(([bit])=>mask&bit);
  if(!a||!b)continue;
  const d=mask===5||mask===10?`M${a[1]},${a[2]} L${b[1]},${b[2]}`:`M${a[1]},${a[2]} Q32,32 ${b[1]},${b[2]}`;
  if(btn.dataset.mask!==String(mask)){
   btn.dataset.mask=String(mask);btn.querySelectorAll('path').forEach(p=>p.setAttribute('d',d));
  }
  btn.setAttribute('aria-label','Fila '+(1+Math.floor(i/3))+', columna '+(1+i%3)+': '+a[3]+' y '+b[3]+(wet?' · con agua':'')+(i===0?' · entrada de la fuente':i===8?' · salida a la charca':''));
 }
}
function turnWaterTile(index){
 const run=roadChallenge;
 if(!run||run.kind!=='water'||run.state!=='pipes'||!roadChallengeValid(run)||!Number.isInteger(index)||index<0||index>=9)return;
 run.waterBoard[index]=rotateWaterPipe(run.waterBoard[index]);notePetInteraction();
 if(waterPipeFlow(run.waterBoard).solved){
  run.round++;run.score=run.round;showPetThought('💦');
  careMemory={...careMemory,roadWaterCheckpoint:readWaterCheckpoint(run.round)};
  if(run.round===3){finishRoadChallenge(run,true);return;}
  saveProgress();run.state='pipe-win';run.message='¡El agua ha llegado a la charca!';
  paintRoadChallenge(run);$('#dinoWaterNext').focus({preventScroll:true});return;
 }
 paintWaterBoard(run);
}
function bindWaterChallenge(){
 const board=$('#dinoWaterBoard');
 for(let i=0;board&&i<9;i++){
  const btn=document.createElement('button');btn.type='button';btn.dataset.waterTile=String(i);btn.className='water-pipe-tile';btn.append(pipeSvg());board.append(btn);
 }
 board?.addEventListener('click',e=>{const b=e.target.closest('button[data-water-tile]');if(b&&!b.disabled)turnWaterTile(+b.dataset.waterTile);});
 $('#dinoWaterNext')?.addEventListener('click',()=>{const r=roadChallenge;if(r?.kind==='water'&&r.state==='pipe-win')beginWaterBoard(r);});
 $('#dinoWaterReset')?.addEventListener('click',()=>{
  const r=roadChallenge;if(r?.kind!=='water'||r.state!=='pipes'||!roadChallengeValid(r))return;
  r.waterBoard=[...r.waterStart];r.message='Canal reiniciado.';paintRoadChallenge(r);$('#dinoWaterBoard button')?.focus({preventScroll:true});
 });
 $('#dinoRoadWaterDrink')?.addEventListener('click',()=>{
  const r=roadChallenge;if(r?.kind!=='water'||!roadChallengeValid(r))return;
  closeRoadChallenge(false);performAction('drink');
 });
}

function streetLandmarkNear(path,x,reach=130){
 if(!path||!Number.isFinite(x))return null;
 const n=roadDistance(path.side,x);
 return streetLandmarksFor(path).find(p=>Math.abs(p.x-n)<=reach)??null;
}
function useStreetLandmark(spot){
 const street=neighborhood,scene=sceneRef;
 if(!street||!scene||!player?.active||streetLandmarkNear(street,logicalRoadX(player.x,scene))!==spot||street.ball||street.opening)return;
 if(Object.hasOwn(ROAD_CHALLENGES,spot.kind)){openRoadChallenge(spot.kind);return;}
 const now=scene.time.now,used=street.landmarkUsed??=new Map();
 if(now-(used.get(spot.kind)??-Infinity)<7000){toast('Espera unos segundos antes de volver a interactuar.');return;}
 used.set(spot.kind,now);
 stopStreetBall(street);notePetInteraction();
 if(spot.kind==='return'){
  const lastSide=street.side,entry=roadX(lastSide,-NEIGHBOR_SAFE_EDGE);
  leaveNeighborhood();setPlotScenePlacement(entry,OUTDOOR_SPAWN_Y,false);
  player.setFlipX(lastSide==='right');markDinoPlacement();saveProgress();toast('🌿 De vuelta al valle.');return;
 }
 if(spot.kind==='park'||spot.kind==='picnic'){performAction('pet');toast((spot.kind==='park'?'🌿 Un descanso entre helechos con ':'🧺 Un descanso en el merendero con ')+petName+'.');return;}
 showPetThought('🌼');toast('🌼 '+spot.title+' · Un rincón tranquilo para recordar a los dinos del valle.');
}
function roadVenueArt(scene,kind){
 const key='street-venue-153-'+kind;if(scene.textures.exists(key))return key;
 const w=kind==='water'?376:kind==='gym'?294:278,h=218;
 const tex=scene.textures.createCanvas(key,w,h),c=tex.getContext(),{curve,oval,poly,line,shine}=shelterCanvasTools(c);
 const W=w/2,base=208;c.save();c.translate(W,base);
 const grad=(x,y,a,b)=>{const g=c.createLinearGradient(0,x,0,y);g.addColorStop(0,a);g.addColorStop(1,b);return g;};
 const soil=(width)=>{oval(0,0,width-4,9,'#3548374a');oval(0,-5,width,15,'#99aa70');oval(0,-5,width*.91,10,'#c7bb85');};
 const wood=(x,y,length)=>{
  curve(x-3,y,6,length,2,'#483f35');curve(x-2,y,2,length-2,1,'#ba986d');
 };
 const shrub=(x,y,sz,kind=0)=>{
  oval(x,y+3,sz*1.35,sz*.25,'#384e435b');
  for(const [a,b,r] of [[-.48,0,.53],[.38,-.1,.69],[0,-.34,.66]]){oval(x+sz*a,y+sz*b,sz*r,sz*r*.61,kind?'#527c66':'#5f805a');oval(x+sz*a-2,y+sz*b-2,sz*r*.63,sz*r*.42,kind?'#7fa289':'#8daa68');}
 };
 if(kind==='memorial'){
  soil(130);
  for(const [x,y,r] of [[-111,-31,22],[112,-27,23],[-88,-42,17],[95,-39,18]])shrub(x,y,r,1);
  // Walled cemetery with an arched gate, weathered headstones and a central obelisk.
  for(const side of [-1,1]){
   const x=side<0?-128:23;
   curve(x,-57,105,42,5,grad(-56,-11,'#899990','#596b64'));
   curve(x-1,-61,107,8,2,'#a8b0a1');
   for(let j=0;j<4;j++)for(let i=0;i<5;i++){
    const dx=x+5+i*20+(j%2?7:0),dy=-52+j*9;
    if(dx+12>x+103)continue;
    line([[dx,dy],[dx+11,dy]],i%2?'#beccad77':'#3c5a5872',1);
   }
  }
  for(const x of [-23,23]){
   curve(x-6,-90,12,75,3,grad(-90,-12,'#bac0ac','#61726b'));
   curve(x-9,-95,18,8,3,'#b2bda6');
  }
  c.strokeStyle='#5e746b';c.lineWidth=7;c.beginPath();c.arc(0,-88,23,Math.PI,0);c.stroke();
  c.strokeStyle='#c0c6a9';c.lineWidth=2;c.beginPath();c.arc(0,-90,21,Math.PI,0);c.stroke();
  for(let i=-1;i<2;i++)line([[i*9,-103+(i?4:0)],[i*9,-60]],'#526559',2.2);
  line([[-19,-79],[19,-79]],'#5a7063',2);
  oval(0,-4,23,6,'#dfcb9b');
  const stone=(x,y,h)=>{
   oval(x,y+1,19,4,'#40544878');
   curve(x-8,y-h,16,h,6,grad(y-h,y,'#b9bfad','#687d73'));
   curve(x-5,y-h+3,3,h-6,2,'#b6c8ae77');
   line([[x-4,y-h+9],[x+4,y-h+9]],'#52665f',1.25);
   line([[x-5,y-h+13],[x+2,y-h+13]],'#52665f88',1);
   oval(x+7,y-3,5,3,x%3?'#d8a6a7':'#ead3a0');
  };
  [[-112,-14,23],[-86,-18,36],[-59,-12,28],[-37,-13,27],[37,-11,32],[56,-14,24],[84,-12,37],[112,-15,25]].forEach(p=>stone(...p));
  poly([[0,-155],[9,-143],[12,-113],[-12,-113],[-9,-143]],grad(-155,-110,'#b9bca6','#657970'));
  poly([[0,-155],[9,-143],[12,-113],[2,-113]],'#798e81');
  shrub(-113,-4,10,1);shrub(115,-5,9,1);
 }else if(kind==='gym'){
  soil(139);
  oval(0,-8,124,11,'#52483c58');
  // Full timber gym with a thick stepped roof, glazed bays and housed equipment.
  poly([[-120,-21],[-111,-115],[-80,-138],[89,-138],[118,-114],[126,-21]],grad(-142,-17,'#bf9e72','#846447'));
  for(let i=0;i<11;i++){const y=-115+i*8.15;line([[-111,y],[117,y]],i%2?'#704f4280':'#edc2906e',1.8);}
  poly([[-135,-106],[-39,-184],[41,-186],[137,-109],[129,-96],[47,-150],[-46,-149],[-127,-95]],grad(-183,-95,'#63887d','#364f4a'));
  for(let i=0;i<8;i++){const y=-163+i*7;line([[-39-(y+163)*.98,y],[42+(y+163)*.97,y-1]],'#9bc0a17a',1.4);}
  poly([[-129,-101],[-42,-158],[43,-158],[130,-103],[130,-97],[42,-151],[-44,-152],[-126,-96]],'#a1a982');
  for(const x of [-84,82]){
   curve(x-25,-100,50,53,6,'#554f43');
   curve(x-21,-96,42,45,3,grad(-96,-51,'#a4c8ad','#597a76'));
   poly([[x-18,-94],[x-3,-94],[x-14,-56],[x-20,-56]],'#efe5b166');
   line([[x,-96],[x,-50]],'#59675e',2);line([[x-21,-73],[x+21,-73]],'#556b62',2);
   curve(x-27,-50,54,6,2,'#c5a077');
  }
  curve(-38,-107,76,88,10,'#554d40');
  curve(-32,-100,64,81,8,grad(-99,-16,'#516863','#344b43'));
  for(const x of [-23,23])wood(x,-70,48);
  line([[-26,-68],[26,-68]],'#c4c0a3',4);
  line([[-24,-67],[24,-66]],'#66786a',2);
  for(const x of [-16,16]){oval(x,-67,6,16,'#333f42');oval(x,-68,2,12,'#98a89b');}
  curve(-35,-19,70,7,3,'#b8a27c');curve(-42,-12,84,6,3,'#d0bb92');
  // Recognizable dumbbell emblem; no decorative words on the façade.
  curve(-24,-141,48,20,5,'#614a36');curve(-22,-139,44,16,5,'#ab865c');
  line([[-13,-131],[13,-131]],'#f6d5aa',2.5);for(const x of [-12,11])curve(x-2,-136,4,10,1,'#f1dfba');
  for(const x of [-128,124])shrub(x,-10,12);
 }else{
  soil(184);
  // Three attractions: a spiral flume, a tall dual slide and a rounded splash basin.
  const rock=grad(-59,-11,'#a6baa0','#7e8974');
  oval(34,-24,142,24,'#60897149');
  oval(33,-17,143,23,rock);
  oval(33,-16,130,19,grad(-33,4,'#a3ded4','#388286'));
  oval(25,-16,105,13,grad(-27,-3,'#6acbc5','#519eac'));
  oval(51,-19,40,4,'#d6f1d7ae');
  oval(111,-10,26,4,'#d8f6df68');
  const tower=(x,y,width)=>{
   for(const dx of [-width*.44,width*.44]){
    wood(x+dx,y+4,Math.min(190,-y-9));
    line([[x+dx,y+15],[x-dx,y+37]],'#b08864',3);
    line([[x+dx,y+56],[x-dx,y+77]],'#b08864',3);
   }
   curve(x-width*.54,y,width*1.08,9,3,'#a7825b');
   line([[x-width*.44,y-3],[x+width*.44,y-3]],'#ebc590',2);
   poly([[x-width*.69,y-20],[x-4,y-42],[x+width*.60,y-23],[x+width*.69,y-19]],grad(y-44,y-16,'#d19071','#9a625d'));
   for(const dx of [-width*.42,width*.38])wood(x+dx,y-19,18);
  };
  const flow=(points,color,highlight,edge,width)=>{
   const draw=(ink,w,offset=0)=>{
    c.strokeStyle=ink;c.lineWidth=w;c.lineCap='round';c.lineJoin='round';c.beginPath();
    c.moveTo(points[0]+offset,points[1]);
    for(let i=2;i<points.length;i+=6)c.bezierCurveTo(points[i]+offset,points[i+1],points[i+2]+offset,points[i+3],points[i+4]+offset,points[i+5]);
    c.stroke();
   };
   draw(edge,width+6);draw(color,width);draw(highlight,Math.max(3,width*.31),-width*.18);
  };
  tower(-93,-126,53);
  flow([-83,-122,-45,-121,-45,-84,-105,-81,-161,-81,-152,-42,-93,-41,-68,-41,-57,-34,-48,-24],'#67a8ad','#a4d8c6','#4c7678',17);
  tower(65,-153,51);
  flow([58,-148,40,-129,104,-113,75,-82,56,-61,30,-49,19,-29],'#cf996c','#efcd8c','#9e724e',12);
  flow([72,-148,56,-132,117,-114,90,-81,71,-59,52,-45,39,-27],'#8abaad','#c3dfc5','#527f7f',14);
  for(const [i,x] of [-47,-31,15,34,52,77,91].entries()){
   const y=-15-i%3*3;oval(x,y,3+i%3,2,'#e1f3df');oval(x+3,y-6-i%4,2,1,'#dbf2d69a');
  }
  // Shade canopies anchor the facility on either side of the water.
  for(const [x,y,s] of [[-157,-29,1],[147,-33,.93]]){
   wood(x,y-12,31);poly([[x-19*s,y-9],[x-6*s,y-25],[x+8*s,y-23],[x+23*s,y-9]],'#ba9270');
   poly([[x-16*s,y-10],[x-6*s,y-23],[x+3*s,y-22],[x+9*s,y-10]],'#efd2a1');
   shrub(x+7,y+18,10);
  }
 }
 c.restore();tex.refresh();return key;
}
function paintStreetLandmark(scene,path,spot,add){
 const x=roadX(path.side,spot.x),y=GROUND_Y-22;
 const g=add(scene.add.graphics({x,y}).setDepth(1.34).setName('street-landmark-'+spot.kind));
 const fill=(color,alpha=1)=>g.fillStyle(color,alpha);
 const shade=(dx,dy,w,h,alpha=.27)=>{fill(0x293d32,alpha);g.fillEllipse(dx,dy,w,h);};
 const rect=(color,x,y,w,h,r=4)=>{fill(color);g.fillRoundedRect(x,y,w,h,r);};
 const oval=(color,x,y,w,h,a=1)=>{fill(color,a);g.fillEllipse(x,y,w,h);};
 const line=(color,width,x,y,z,t,a=1)=>{g.lineStyle(width,color,a);g.lineBetween(x,y,z,t);};
 const stones=(x,y,n=4)=>{for(let i=0;i<n;i++){const dx=x+i*15,dy=y+(i%2)*2;shade(dx,dy+2,19,6,.22);oval(0x7d9082,dx,dy,15,7);oval(0xa6b8a4,dx-2,dy-1,8,2,.75);}};
 shade(0,0,226,23,.19);
 oval(0x749659,0,-12,211,38,.85);oval(0xb1bd70,0,-14,182,27,.56);
 if(spot.kind==='park'){
  shade(-43,-3,75,10);
  rect(0x53463a,-68,-18,8,18);rect(0x53463a,-19,-18,8,18);
  rect(0x916b48,-72,-40,66,21);rect(0xb98c5d,-72,-40,66,5);
  rect(0xd0a36d,-74,-22,69,7);rect(0x664c39,-70,-15,62,3);
  const a=26,b=75;
  line(0x674c36,5,a,-4,a+8,-65);line(0x674c36,5,b,-4,b-8,-65);
  line(0xad835a,7,a+4,-64,b-4,-64);line(0xc69b69,2,a+4,-67,b-4,-67);
  line(0xd0ae70,2,43,-59,43,-20);line(0xd0ae70,2,61,-59,61,-20);
  rect(0xa57b53,39,-22,26,6,2);stones(-7,1);
 }else if(spot.kind==='butterfly'){
  for(let n=0;n<16;n++){
   const dx=-94+n*12,dy=-12-n%3*5;
   line(0x5c854d,2,dx,dy+8,dx+2,dy-9);
   oval([0xf0cd8b,0xce92a0,0xdbdec9][n%3],dx+2,dy-9,9,6);
  }
  for(const [dx,dy,col] of [[-42,-50,0xe5b977],[0,-67,0xd18c9c],[55,-45,0xf2da9c]]){
   line(0x553b37,1.3,dx,dy-3,dx,dy+4);
   oval(col,dx-3,dy-2,7,5);oval(col,dx+3,dy-2,7,5);
  }
 }else if(spot.kind==='picnic'){
  shade(0,-2,148,13);
  for(const dx of [-51,51]){
   line(0x644d38,6,dx-10,-1,dx+11,-34);line(0x644d38,6,dx+10,-1,dx-11,-34);
  }
  rect(0x9e754c,-70,-42,140,11,4);line(0xd0a76e,2,-67,-40,69,-40);
  rect(0xb59065,-74,-19,148,6,3);rect(0xad7954,15,-58,30,17,5);
  line(0xe6bf83,1.4,17,-50,42,-50);oval(0xc39669,30,-58,27,5);
  stones(-86,2,3);
 }else if(spot.kind==='memorial'||spot.kind==='gym'||spot.kind==='water'){
  add(scene.add.image(x,y+10,roadVenueArt(scene,spot.kind)).setOrigin(.5,1).setDepth(1.345).setName('street-venue-art-'+spot.kind));
 }else if(spot.kind==='return'){
  shade(0,-1,96,12,.23);
  rect(0x5a4a39,-5,-48,10,46);
  rect(0x866344,-4,-48,4,43);
  rect(0xab8257,-30,-57,60,21,5);
  line(0xe4c498,2,-25,-54,25,-54);
  const dir=path.side==='left'?1:-1;
  line(0x594a35,3,-14*dir,-46,16*dir,-46);
  fill(0x594a35);g.fillTriangle(16*dir,-52,25*dir,-46,16*dir,-40);
  stones(-35,0,3);
 }
 return {spot};
}

function paintStreetChunk(scene,path,index,biome){
 const start=index*ROAD_CHUNK,lo=Math.min(roadX(path.side,start),roadX(path.side,start+ROAD_CHUNK)),w=ROAD_CHUNK;
 const phaseOrigin=path.side==='left'?0:13300;
 const phase=((lo-phaseOrigin)%512+512)%512;
 const items=[],add=o=>(items.push(o),o),foliage=[],landmarks=[],frontage=path.lotFrontage??0,
  localX=p=>roadX(path.side,p.distance+frontage),
  homes=path.houses.filter(p=>p.local&&p.distance+frontage>=start&&p.distance+frontage<start+w);
 const spots=streetLandmarksFor(path);
 add(scene.add.tileSprite(lo+w/2,GROUND_Y+114,w,228,'dm-ground-'+biome).setOrigin(.5).setDepth(.05).setTilePosition(phase,0).setName('street-valley-ground'));
 add(scene.add.tileSprite(lo+w/2,DINO_TRAIL_CENTER_Y,w,76,'dm-trail-'+biome).setOrigin(.5).setDepth(.62).setTilePosition(phase,0).setName('street-valley-trail'));
 let paintSeed=81081+index*139+biome*219;const rng=()=>((paintSeed=(Math.imul(paintSeed,1664525)+1013904223)>>>0)/4294967296);
 for(let d=start+44,i=0;d<start+w-30;d+=88+rng()*69,i++){
  const x=roadX(path.side,d),near=d<frontage||homes.some(h=>Math.abs(localX(h)-x)<158)||!!streetLandmarkNear(path,x,106);
  const y=GROUND_Y-18-(i%3)*3,s=.5+rng()*.49;
  if(!near){
   const key='dm-tree-'+Math.floor(rng()*3),depth=1.1+y/10000;
   add(scene.add.ellipse(x+8*s,y+1,92*s,16*s,0x354334,.29).setDepth(depth-.02));
   add(scene.add.ellipse(x,y+1,49*s,8*s,0x383b2d,.31).setDepth(depth-.01));
   add(scene.add.image(x,y,key+'-trunk').setOrigin(.5,238/244).setScale(s).setDepth(depth+.02).setName('street-valley-trunk'));
   foliage.push([add(scene.add.image(x,y-76*s,key+'-crown').setOrigin(.5,162/244).setScale(s).setDepth(depth+.02).setName('street-valley-crown')),.073]);
  }
  foliage.push([add(scene.add.image(x+35,GROUND_Y-14,'dm-bush').setOrigin(.5,1).setScale(.36+rng()*.49).setDepth(1.25)),.044]);
 }
 if(index>0||start===0){
  const lane=add(scene.add.graphics().setDepth(.53).setName('street-foreground-dirt'));
  for(let px=0;px<w;px+=18){
   const dx=start+px,fac=Math.min(1,dx/170);if(fac<=0)continue;
   const yy=GROUND_Y+worldPetLane(roadX(path.side,dx));
   const xx=roadX(path.side,dx+9);
   if(rng()<.57){lane.fillStyle(0xd0a577,.22*fac);lane.fillEllipse(xx,yy+(rng()-.5)*53,1.8+rng()*9,1+rng()*2);}
   if(rng()<.47){lane.fillStyle(0x302a2b,.14*fac);lane.fillEllipse(xx,yy+(rng()-.5)*68,3+rng()*10,1.5+rng()*2);}
  }
 }
 const details=add(scene.add.graphics().setDepth(1.23).setName('street-verge-details'));
 for(let d=start+9,i=0;d<start+w-5;d+=24+rng()*25,i++){
  const x=roadX(path.side,d),y=GROUND_Y-17-i%8;
  details.lineStyle(1.7,i%5?0x4d8752:0xb6cc74,.85);details.lineBetween(x,y,x-5,y-7-i%4);details.lineBetween(x,y,x+4,y-8-i%7);
  if(i%5===0){details.fillStyle(i%2?0xf9df9e:0xe4b997,.94);details.fillEllipse(x+4,y-8-i%7,5.4,4);}
  const inVenue=!!streetLandmarkNear(path,x,118);
  if(!inVenue&&i%3===0){
   const variant=(i+index+(path.side==='left'?0:2))%4,dir=(i+index)%2?1:-1;
   if(variant<2){
    details.fillStyle(0x465b42,.30);details.fillEllipse(x,y+3,44,9);
    details.fillStyle(variant?0x6a8b59:0x5c8067,.95);details.fillEllipse(x+2*dir,y-6,34,14);
    details.fillStyle(variant?0x9ca66d:0x85a581,.95);details.fillEllipse(x-4*dir,y-9,24,9);
    for(let j=0;j<3;j++){details.fillStyle(j%2?0xf0cd91:0xdfa6a6,.90);details.fillEllipse(x+(j-1)*7,y-13+j%2*4,4+j,3);}
   }else if(variant===2){
    for(let j=0;j<3;j++){
     details.fillStyle(0x4c6056,.36);details.fillEllipse(x+j*10,y+3,15,6);
     details.fillStyle(0x76877b,.93);details.fillEllipse(x+j*10,y-2-(j%2)*2,13+j*3,8+(j%2)*2);
     details.fillStyle(0xa6b29a,.76);details.fillEllipse(x+j*10-2,y-5-(j%2)*2,6+j,2.5);
    }
   }else{
    for(let j=0;j<6;j++){
     const px=x+(j-2.5)*7,dy=Math.abs(j-2.5)*3;
     details.lineStyle(2,j%2?0x769563:0x97ab69,.86);details.lineBetween(x,y+1,px,y-17+dy);
    }
   }
  }
 }
 for(const p of homes){
  const key='street-home-'+[p.shelter,p.palette,p.entry,p.decor,p.flag,encodeURIComponent(p.sign||'')].join('-');
  if(!scene.textures.exists(key)){
   const t=scene.textures.createCanvas(key,340,270);
   paintShelterOutside(t.getContext(),{type:p.shelter,palette:p.palette,entry:p.entry,decor:p.decor,flag:p.flag,sign:p.sign});t.refresh();
  }
  add(scene.add.ellipse(localX(p),GROUND_Y-2,246,20,0x294239,.24).setDepth(1.37));
  add(scene.add.image(localX(p),GROUND_Y-108,key).setScale(.9).setDepth(1.42).setName('street-home-'+p.key));
  const a=npcArtKey(scene,p.art),spriteKey=a??'street-npc-'+p.key;
  if(!scene.textures.exists(spriteKey))makeNewNeighborTexture(scene,spriteKey,p);
  const nx=localX(p)+roadSign(path.side)*82;
  p.obj=add(scene.physics.add.sprite(nx,GROUND_Y-(a?47:43)-NPC_REAR_LANE,spriteKey,0).setDepth(4).setScale(1.02).setName(p.key));
 p.obj.body.setAllowGravity(false).setImmovable(true);
 Object.assign(p,{range:[nx-86,nx+86],energy:.86,fun:.6,canSpeak:p.canSpeak??0,first:p.hello,play:p.hello});
  p.obj.setFlipX(path.side==='right');p.obj.anims.play(spriteKey+'-idle');p.spriteKey=spriteKey;
  add(scene.add.ellipse(nx,GROUND_Y+1-NPC_REAR_LANE,60,10,0x243b35,.24).setDepth(1.38));
 }
 for(const spot of spots)if(spot.x>=start&&spot.x<start+w)landmarks.push(paintStreetLandmark(scene,path,spot,add));
 return {items,foliage,homes,landmarks};
}
function streetNearbyHouse(){
 const lot=connectedRoadLotAt(logicalRoadX());
 const candidates=neighborhood?.houses.filter(h=>h.local&&Math.abs((h.obj?.x??Infinity)-player.x)<=160);
 // The owner of the current contiguous lot wins over background NPC properties.
 return lot??candidates?.sort((a,b)=>Math.abs(a.obj.x-player.x)-Math.abs(b.obj.x-player.x))[0]??null;
}
function syncStreetDoorControls(force=false){
 if(!neighborhood)return;
 const room=streetNearbyHouse(),remote=!!room&&!room.local&&!room.self&&Math.abs(logicalRoadX()-room.x)<=115;
 const id=remote?[room.key,room.canEnter,room.canKnock].join(':'):null;
 if(!force&&id===neighborhood.near)return;
 neighborhood.near=id;
 $('#neighborStreetActions').hidden=!remote||!(room.canEnter||room.canKnock);
 $('#streetVisit').hidden=!remote||!(room.canEnter||room.canKnock);
 $('#streetVisit').textContent=room?.canEnter?'🚪 Entrar al refugio':'🔽 Tocar puerta';
 $('#streetMailboxOpen').hidden=!remote||!room.canEnter;
}
function streetNotice(text='',room=null){
 if(!text)return;
 if(!room||!text.startsWith(room.name+':')){toast(text);return;}
 const card=$('#neighborLine');
 card.dataset.street='true';
 $('#neighborSpeaker').textContent=room.name+':';
 $('#neighborWords').textContent=text.slice(room.name.length+1).trim();
 card.hidden=false;clearTimeout(npcSpeechTimer);
 npcSpeechTimer=setTimeout(()=>{if(card.dataset.street==='true'){card.hidden=true;delete card.dataset.street;}},4200);
}
function updateStreetNeighbors(input){
 const path=neighborhood;if(!path)return;
 if(path.socket!==liveSocket)notifyStreetPresence(true);

 if(input&&path.ball)stopStreetBall(path,true);
 const near=streetNearbyHouse();
 if(near?.local&&near.obj?.active&&!path.ball&&!near.joinedGame)near.obj.setFlipX(player.x<near.obj.x);
 syncStreetDoorControls();
 // Shared exterior: walking never starts a private visit or reconnects the socket.
}
function setStreetBallControls(round=null,locked=false){
 for(const button of [$('#ball'),$('#socialBall')]){
  if(!button)continue;
  const caption=button.querySelector('.action-caption');
  button.disabled=locked;const text=round?'Pasar · '+round+'/3':'Pelota';
  if(caption)caption.textContent=text;else button.textContent='⚽ '+text;
 }
}
function stopStreetBall(path,reset=false){
 const game=path.ball;if(!game)return;
 path.ball=null;game.tween?.stop();game.prop?.destroy();
 if(game.neighbor.obj?.active)game.neighbor.obj.anims.play(game.neighbor.spriteKey+'-idle',true);
 setStreetBallControls();
 if(reset)syncStreetDoorControls(true);
}
function playStreetBall(){
 const path=neighborhood,scene=sceneRef,n=streetNearbyHouse();
 if(!path||!n?.local||!n.obj?.active||!player?.active||path.ball?.locked||path.ball&&path.ball.neighbor!==n)return;
 if(Math.abs(n.obj.x-player.x)>175)return;
 cancelNeighborGame(scene);stopDinoReunion(scene);stopDinoBowl(scene);stopDinoMealVisual(scene);notePetInteraction();removeScooter(scene);setMapRoute(null);resetEdgeSteering();touchDirection=0;
 player.setVelocityX(0);player.setAccelerationX(0);player.setFlipX(n.obj.x<player.x);
 n.obj.setFlipX(player.x<n.obj.x);n.obj.anims.play(n.spriteKey+'-talk',true);
 const from={x:player.x,y:GROUND_Y-25+dinoForegroundY()},to={x:n.obj.x,y:GROUND_Y-28};
 if(Math.abs(from.x-to.x)<32)to.x+=from.x<=to.x?32:-32;
 const game=path.ball??={neighbor:n,round:0,prop:createVisibleBall(from.x,from.y).setName('street-active-ball')};
 game.prop.setDisplaySize(31,31);game.prop.setPosition(from.x,from.y);
 game.locked=true;game.round++;setStreetBallControls(game.round,true);
 streetNotice(n.name+': '+['¡Va la primera!','¡Otra más!','¡El último pase!'][game.round-1],n);
 const flight=(a,b,done)=>{
  const progress={t:0};
  game.tween=scene.tweens.add({targets:progress,t:1,duration:390,
   onUpdate:()=>{const v=neighborGameArc(a,b,progress.t,29);game.prop.setPosition(v.x,v.y);},
   onComplete:()=>{if(neighborhood===path&&path.ball===game){playDinoSound('ballTap','trail',.77);done();}}
  });
 };
 playDinoSound('ballTap');
 flight(from,to,()=>flight(to,from,()=>{
  if(game.round<3){game.locked=false;setStreetBallControls(game.round+1,false);return;}
  stopStreetBall(path);
  path.happyUntil=scene.time.now+1350;
  meters.happiness=Math.min(100,meters.happiness+8);
  showPetThought('💚');showNeighborFeeling(scene,n,'💚');
  refreshMood();updateHud();saveProgress();
  streetNotice(n.name+': ¡Qué buenos pases!',n);toast('⚽ '+petName+' y '+n.name+' han jugado juntos.');
 }));
}
function streetError(error){
 return {door_far:'Acércate un poco más a la puerta.',no_apples:'No te quedan manzanas en la mochila.',neighbor_unavailable:'Esa casa ya no está disponible para visitas.',invalid_note:'Escribe una nota de hasta 160 caracteres, sin enlaces ni usuarios de Telegram.',
  rate_limited:'Ya has dejado varias notas. Vuelve a probar más tarde.',unavailable:'No se pudo entregar ahora. Tu nota sigue aquí.',request_conflict:'Vuelve a abrir el buzón para enviar otra nota.'}[error]||error||'No se pudo usar el buzón.';
}
function useStreetDoor(room,path){
 if(neighborhood!==path||!room||room.local||room.self||Math.abs(logicalRoadX()-room.x)>115)return;
 if(room.canEnter)void offerConnectedLand(room,path);
 else if(room.canKnock)void sendStreetAction('knock',room);
}
function openStreetMailbox(){
 const room=guestShelter&&liveMeetVisit?.terrain?.door?{key:liveMeetVisit.target,name:guestShelter.name,canEnter:true}:streetNearbyHouse();
 if(!room||room.local||room.self||!room.canEnter)return;
 if(!guestShelter&&Math.abs(logicalRoadX()-room.x)>115)return;
 neighborhoodMailbox={key:room.key,name:room.name,entry:guestShelter?liveMeetVisit?.entry:null};
 $('#streetMailboxTitle').textContent='📫 Buzón de '+room.name;
 $('#streetMailboxStatus').textContent='';$('#streetMailboxText').value='';
 $('#streetMailbox').hidden=false;syncTelegramBackButton();
}
function closeStreetMailbox(){
 neighborhoodMailbox=null;const panel=$('#streetMailbox');if(panel){if(panel.contains(document.activeElement))document.activeElement?.blur();panel.hidden=true;}syncTelegramBackButton();
}
const streetActionPending=new Set(),streetActionReceipts=new Map();
async function sendStreetAction(type,selected=null){
 const mailbox=['note','gift','apple'].includes(type);
 const room=mailbox?neighborhoodMailbox:selected??streetNearbyHouse();
 if(!room||!neighborhood&&!room.entry||room.self)return;
 const note=type==='note'?$('#streetMailboxText').value.trim():undefined;
 if(type==='note'&&!note){$('#streetMailboxStatus').textContent='Escribe una nota antes de enviarla.';$('#streetMailboxText').focus();return;}
 if(!mailbox&&(type!=='knock'||!room.canKnock||Math.abs(logicalRoadX()-room.x)>115))return;
 const signature=JSON.stringify([room.key,type,note??'']),button=$(type==='note'?'#streetMailboxSend':type==='gift'?'#streetGift':type==='apple'?'#streetApple':'#streetVisit');
 if(streetActionPending.has(signature))return;
 const request=streetActionReceipts.get(signature)??privateMessageId();
 if(streetActionReceipts.size>40)streetActionReceipts.clear();
 streetActionReceipts.set(signature,request);streetActionPending.add(signature);
 if(button)button.disabled=true;
 try{
  const result=await socialApi('/api/world/neighborhood/action',{key:room.key,type,text:note,entry_id:room.entry||undefined,request_id:request,world_invite:worldMeetInvite||undefined});
  streetActionReceipts.delete(signature);
  if(result.wallet){walletRevision++;walletBalance=result.wallet;walletFresh=true;updateHud();updateWalletSummary();}
  const message=type==='note'?'📫 Nota dejada en el buzón.':type==='apple'?'🍎 Manzana regalada.':type==='gift'?'💐 Ramo de flores dejado.':'🔔 Has tocado a la puerta de '+room.name+'.';
  if(type==='gift'&&guestShelter&&liveMeetVisit?.target===room.key)guestShelter.giftAt=Date.now();
  if(mailbox&&neighborhoodMailbox===room){if(type==='note'){$('#streetMailboxText').blur();$('#streetMailboxText').value='';}$('#streetMailboxStatus').textContent=message;}
  else toast(message);
 }catch(e){if(mailbox&&neighborhoodMailbox===room)$('#streetMailboxStatus').textContent=streetError(e.message);else toast(streetError(e.message));}
 finally{if(button)button.disabled=false;streetActionPending.delete(signature);}
}

let guestShelter=null,shelterJoinUntil=0,ownShelterWire='',nextShelterCheck=0,invitedShelter=false,resumeGuestShelter=false;
function canEnterGuestShelter(){return !!(liveMeetVisit&&!liveMeetVisit.pending&&liveMeetVisit.price===0||worldMeetInvite&&invitedShelter);}
const shelterPeers=new Map();
function dinoShelterCaption(){return guestShelter?'🏡 Refugio de '+guestShelter.name:activeMapZone(0,true,effectiveShelter().type);}
function sendShelterMessage(type,more={}){
 if(liveSocket?.readyState!==1||!liveSelf)return false;
 try{liveSocket.send(JSON.stringify({type,...more}));return true;}catch(_){return false;}
}
function syncLiveShelter(time){
 if(!liveRosterReady()||liveRoom!==WORLD_LIVE_REQUEST)return;
 if(guestShelter&&time>=nextShelterCheck){nextShelterCheck=time+10000;sendShelterMessage('shelter_check');}
 const look={...effectiveShelter(),tree:homeTreeStage(careMemory.homeTreeAt),items:homeDecor,positions:homeDecorPositions,finish:{...homeFinish,lampOn:homeFinish.lampOn&&(!!guestShelter||!isSleeping)},colors:furnitureColors,litter:poopCount};
 const wire=JSON.stringify(look);
 if(wire!==ownShelterWire&&time>=(sceneRef?.nextShelterSync??0)&&sendShelterMessage('shelter_sync',{look})){
  ownShelterWire=wire;if(sceneRef)sceneRef.nextShelterSync=time+300;
 }
}
function enterGuestShelter(){
 if(!canEnterGuestShelter()||homeInside||!player?.active||Date.now()<shelterJoinUntil)return;
 if(!sendShelterMessage('shelter_join')){toast('Conéctate de nuevo para entrar.');return;}
 shelterJoinUntil=Date.now()+5000;
}
function leaveGuestShelter(reason='',notify=true){
 shelterJoinUntil=0;shelterPeers.clear();
 if(!guestShelter)return;
 if(notify)sendShelterMessage('shelter_leave');
 closeStreetMailbox();guestShelter=null;
 setPlotScenePlacement(HOME_DOOR_X,OUTDOOR_SPAWN_Y,false);
 sceneRef.sendHomeAnchor=true;
 refreshSceneShelter();updateHomeCareUI();
 if(reason)toast(reason);
}
function handleShelterMessage(m){
 if(m.type==='shelter_entry'&&shelterJoinUntil&&canEnterGuestShelter()){
  shelterJoinUntil=0;
  guestShelter={name:String(m.name||'tu visita').slice(0,20),look:m.look||{}};
  setPlotScenePlacement(ROOM_PICTURE.cx,GROUND_Y-62,true);placeDinoAtRoomCenter();refreshSceneShelter();updateHomeCareUI();
  updateDinoMeetStatus('📍 En el refugio de '+guestShelter.name);
  return;
 }
 if(m.type==='shelter_roster'){
  shelterPeers.clear();
  if(!homeInside)return;
  for(const p of Array.isArray(m.peers)?m.peers:[]){
   if(!p?.uid||p.uid===liveSelf)continue;
   if(!livePeers[p.uid])addRemotePeer({...p,canWhisper:false});
   shelterPeers.set(p.uid,p);
  }
  if(guestShelter&&m.look&&JSON.stringify(m.look)!==JSON.stringify(guestShelter.look)){
   guestShelter.look=m.look;refreshSceneShelter();sceneRef?.renderHomeDecor();updateHomeCareUI();
  }
  return;
 }
 if(m.type==='shelter_exit'){
  const name=guestShelter?.name;
  leaveGuestShelter(m.reason||'',false);
  if(name&&canEnterGuestShelter())updateDinoMeetStatus('📍 Fuera del refugio de '+name);
  else if(!name&&m.reason)toast(m.reason);
  return;
 }
 if(m.type==='shelter_notice'){shelterJoinUntil=0;toast(m.text);return;}
 if(m.type==='shelter_help'&&poopCount>0){
  poopCount--;updateHomeCareUI();updateHud();saveProgress();
  toast('🧹 '+String(m.name||'Una mascota amiga')+' ha ayudado a limpiar tu refugio.');
 }
}

function onlineMeetNotice(text){
 const note=$('#onlineMeetNotice');if(note){note.hidden=!text;note.textContent=text;}
}
async function sendOnlineMeeting(p,kind){
 try{
  await socialApi('/api/online/meet',{action:'send',kind,target:p.id});
  onlineMeetNotice(kind==='world'?'Invitación enviada a '+p.name+'. Cuando acepte, llegará cerca de ti.':'Solicitud de visita enviada a '+p.name+'.');
 }catch(e){onlineMeetNotice(e.message);}
}
function onlinePetCard(p,actions){
 const card=document.createElement('article'),title=document.createElement('b'),row=document.createElement('div');
 title.textContent=socialPetLabel(p);row.append(...actions);card.append(title,row);return card;
}
function canShowGlobalOnline(){return $('#socialHub')?.hidden===false&&$('#playersSocialPanel')?.hidden===false;}
async function loadOnlinePlayers(more=false){
 if(!canShowGlobalOnline()||!capuOnlineAccount()||onlineRosterRequest||more&&onlineRosterNext==null)return;
 onlineRosterRequest=more?'more':'first';
 try{
  const {pets,next}=await socialApi('/api/online/players?offset='+(more?onlineRosterNext:0));
  const box=$('#onlinePlayersList');if(!box||!canShowGlobalOnline())return;
  const rows=Array.isArray(pets)?pets:[],signature=JSON.stringify(rows);
  if(!more&&box.dataset.expanded==='yes')return;
  if(!more&&signature===onlineRosterSig&&box.childNodes.length)return;
  onlineRosterNext=Number.isSafeInteger(next)?next:null;
  if(!more){onlineRosterSig=signature;box.replaceChildren();}
  if(more)box.dataset.expanded='yes';
  const seen=new Set([...box.children].map(c=>c.dataset.peer));
  for(const p of rows){
   if(!/^[a-f0-9]{20}$/i.test(p.id??'')||seen.has(p.id))continue;
   seen.add(p.id);const buttons=[];
   if(p.canInvite)buttons.push(makeSocialButton('Invitar a donde estoy',()=>sendOnlineMeeting(p,'world')));
   if(p.visit!=='closed'||publicLivePlotPeers().some(peer=>peer.id===p.id))buttons.push(makeSocialButton('Visitar Tierra',()=>goToPublicExterior(p)));
   const card=onlinePetCard(p,buttons);card.dataset.peer=p.id;
   if(!buttons.length){const note=document.createElement('small');note.textContent='No acepta invitaciones ni visitas.';card.append(note);}
   box.append(card);
  }
  if(!box.children.length)box.textContent='Aún no hay otras mascotas conectadas. Puedes entrar arriba y explorar mientras llegan.';
  $('#moreOnlinePlayers').hidden=onlineRosterNext==null;
 }catch(e){if(!$('#onlinePlayersList')?.childNodes.length)onlineMeetNotice('No pude cargar los conectados. Pulsa Actualizar.');}
 finally{onlineRosterRequest=null;}
}
async function answerOnlineMeeting(invite,action){
 try{
  const result=await socialApi('/api/online/meet',{action,id:invite.id});
  const message=action==='decline'?'Solicitud descartada.':result.join?'Entrando al mundo invitado…':'Has permitido que esa mascota visite durante 30 minutos.';
  onlineMeetNotice(message);if(friendInboxOpen())$('#friendInboxStatus').textContent=message;
  if(result.join){rememberLiveMeetOrigin();if(neighborhood)leaveNeighborhood();leaveGuestShelter();invitedShelter=false;resumeGuestShelter=false;liveMeetVisit=null;dinoMeetFocus=null;if(liveMeetOrigin)liveMeetOrigin.pending=true;worldMeetInvite=result.join;closeSocialHub();connectLive(WORLD_LIVE_REQUEST,true);}
  loadOnlineMeetInbox(true);
 }catch(e){onlineMeetNotice(e.message);if(friendInboxOpen())$('#friendInboxStatus').textContent=e.message;}
}
let onlineMeetLoading=false,onlineMeetBadge=0;
async function loadOnlineMeetInbox(force=false){
 if(onlineMeetLoading||!capuOnlineAccount()||!force&&!liveRosterReady()||hiddenAt)return;
 onlineMeetLoading=true;
 try{
  const {requests}=await socialApi('/api/online/meet');
  const box=$('#onlineMeetInbox');if(!box)return;
  const rows=(Array.isArray(requests)?requests:[]).filter(invite=>invite.kind==='world'),sig=JSON.stringify(rows);
  const unread=rows.length,shortcut=document.querySelector('[data-online-shortcut=friends]');
  if(onlineMeetBadge!==unread&&shortcut){
   onlineMeetBadge=unread;shortcut.textContent=unread?'🏡 Visitar · '+unread:'🏡 Visitar';
  }
  updateFriendInboxBell();
  if(sig===onlineMeetSig)return;
  onlineMeetSig=sig;box.replaceChildren();
  const extra=$('#meetInboxList');extra?.replaceChildren();
  for(const invite of rows){
   const pet=invite.pet;
   const title=pet.name+' te invita a '+countryWorldName(invite.country);
   const addTo=node=>{if(!node)return;const accept=makeSocialButton('Entrar gratis',()=>answerOnlineMeeting(invite,'accept'));
    node.append(onlinePetCard({name:title},[accept,makeSocialButton('Ahora no',()=>answerOnlineMeeting(invite,'decline'))]));};addTo(box);addTo(extra);
  }
 }catch(_){}finally{onlineMeetLoading=false;}
}
const bootToFriendInbox=new URLSearchParams(location.search).get('inbox')==='1';
const bootToGeneralChat=new URLSearchParams(location.search).get('chat')==='1';
let bootToPrivateChat=new URLSearchParams(location.search).get('private')==='1';
const bootToPublicPlaza=new URLSearchParams(location.search).get('plaza')==='1';
let friendInboxPending=null,friendInboxSig='',friendInboxCount=0,friendInboxSeen=null,friendInboxResponse=null,friendInboxWrite=false,friendInboxRevision=0;
let nurseryPendingCount=0,nurseryNewsCount=0,nurseryRequest=null,nurseryLastFetch=0,nurseryBabies=[],nurserySignature='';
let shopGiftUnread=0,shopGiftSignature='',shopGiftWriting=null;
function renderShopGiftInbox(data){
 if(!Array.isArray(data.gifts)||!Number.isSafeInteger(data.gift_unread))return;
 const view=$('#shopGiftInbox'),list=$('#shopGiftInboxList'),status=$('#shopGiftInboxStatus');
 shopGiftUnread=data.gift_unread;
 const sig=JSON.stringify(data.gifts);if(sig===shopGiftSignature)return;
 shopGiftSignature=sig;if(!view||!list)return;
 view.hidden=!data.gifts.length;list.replaceChildren();
 for(const entry of data.gifts){
  const buttons=entry.seen?[]:[makeSocialButton('Marcar como visto',async()=>{
   if(shopGiftWriting)return;
   const pending=friendInboxPending;
   shopGiftWriting=entry.id;friendInboxRevision++;if(status)status.textContent='';
   try{
    if(pending)await pending;
    const updated=await socialApi('/api/social/inbox',{kind:'shop_gift_seen',id:entry.id});
    renderShopGiftInbox(updated);updateFriendInboxBell();
   }catch(e){if(status)status.textContent=e.message;}
   finally{shopGiftWriting=null;}
  })];
  const card=onlinePetCard({name:(entry.seen?'':'🔔 ')+'🎁 '+entry.sender+' te regaló '+entry.title},buttons);
  list.append(card);
 }
}
function friendInboxOpen(){return !$('#socialHub')?.hidden&&!$('#socialInboxPanel')?.hidden;}
function updateFriendInboxBell(){
 const {unread,pending,total:count}=inboxBadgeState({messages:privateUnread.size,news:plotInboxUnread+nurseryNewsCount+shopGiftUnread,friends:friendInboxCount+nurseryPendingCount,invites:onlineMeetBadge});
 syncInboxSummary(unread,pending);
 for(const id of ['gameInboxCount','tabInboxCount']){
  const badge=$('#'+id);if(!badge)continue;badge.hidden=!count;badge.textContent=count>99?'99+':String(count);
 }
 const label=$('#gameInboxLabel'),bell=$('#gameInboxBell');if(label&&label.textContent!=='Avisos')label.textContent='Avisos';
 if(bell){bell.dataset.pending=String(count>0);bell.setAttribute('aria-label',count?'Avisos: '+unread+' sin leer y '+pending+' por responder':'Avisos');}
}
function openFriendInbox(){openSocialHub('inbox');void refreshDinoNursery(true);renderPrivateInboxBadges();refreshPrivateInbox(true);watchVisiblePlotRows();const panel=$('#socialInboxPanel');if(panel)panel.scrollTop=0;}
async function resolveFriendInbox(entry,accept){
 if(friendInboxWrite)return;friendInboxWrite=true;friendInboxRevision++;
 const status=$('#friendInboxStatus');
 try{
  await socialApi('/api/social/bonds',{target:entry.target,kind:accept?'friend_accept':'friend_decline'});
  const data=friendInboxResponse;
  if(data){friendInboxResponse={count:Math.max(0,data.count-1),requests:data.requests.filter(x=>x.target!==entry.target)};friendInboxCount=friendInboxResponse.count;renderFriendInbox(friendInboxResponse);updateFriendInboxBell();}
  status.textContent=accept?'💚 ¡Ya sois amigos!':'Solicitud descartada.';
 }catch(e){status.textContent=e.message;}
 finally{friendInboxWrite=false;}
}
function renderFriendInbox(data){
 const list=$('#friendInboxList');if(!list)return;
 const signature=JSON.stringify(data);if(friendInboxSig===signature)return;
 friendInboxSig=signature;list.replaceChildren();
 for(const entry of data.requests){
  const card=onlinePetCard({name:socialPetLabel(entry)+' quiere ser tu amigo'},[
   makeSocialButton('💚 Aceptar',()=>resolveFriendInbox(entry,true)),
   makeSocialButton('Ahora no',()=>resolveFriendInbox(entry,false))
  ]);
  list.append(card);
 }
 if(data.count>data.requests.length){const more=document.createElement('small');more.textContent='Mostrando las solicitudes más recientes. Al responder, aparecerán las demás.';list.append(more);}
}
function loadFriendInbox(force=false){
 if(friendInboxWrite||shopGiftWriting||hiddenAt||!capuOnlineAccount()||!force&&!onlineRegistered)return;
 if(friendInboxPending)return friendInboxPending;
 const status=$('#friendInboxStatus'),revision=friendInboxRevision;
 friendInboxPending=fetch('/api/social/inbox',{headers:apiHeaders(),cache:'no-store',signal:globalThis.AbortSignal?.timeout?.(8500)}).then(async r=>{
  const data=await r.json();if(!r.ok||!Array.isArray(data.requests)||!Number.isSafeInteger(data.count))throw Error(data.error||'No se pudieron cargar los avisos.');
  if(friendInboxWrite||revision!==friendInboxRevision)return;
  renderShopGiftInbox(data);
  const prev=friendInboxSeen;
  inboxRequestCheckFailed=false;friendInboxResponse=data;friendInboxCount=data.count;friendInboxSeen=new Set(data.requests.map(x=>x.target));
  updateFriendInboxBell();
  if(!prev||force||friendInboxSig!==JSON.stringify(data)){
   renderFriendInbox(data);
   status.textContent=data.count?'🤝 '+data.count+(data.count===1?' solicitud de amistad':' solicitudes de amistad'):onlineMeetBadge?'Aquí están tus invitaciones pendientes.':'No tienes solicitudes de amistad pendientes.';
  }
  if(prev&&[...friendInboxSeen].some(id=>!prev.has(id))&&!friendInboxOpen())toast('🔔 Nueva solicitud de amistad. Toca la campana para verla.');
 }).catch(()=>{if(!friendInboxResponse){inboxRequestCheckFailed=true;updateFriendInboxBell();if(friendInboxOpen())status.textContent='No se pudieron cargar tus avisos. Pulsa Actualizar para reintentar.';}}).finally(()=>{friendInboxPending=null;});
 return friendInboxPending;
}
$('#gameInboxBell')?.addEventListener('click',openFriendInbox);
$('#refreshFriendInbox')?.addEventListener('click',()=>{loadFriendInbox(true);loadOnlineMeetInbox(true);refreshPrivateInbox(true);loadPlotInbox(true);void refreshDinoNursery(true);});
$('#privateInboxOpenChat')?.addEventListener('click',()=>openPrivateChat(privateInboxGroups()[0]?.peer.uid??whisperPartner));
$('#refreshOnlinePlayers')?.addEventListener('click',()=>{
 delete $('#onlinePlayersList').dataset.expanded;onlineRosterSig='';loadOnlinePlayers();loadOnlineMeetInbox(true);
});
$('#moreOnlinePlayers')?.addEventListener('click',()=>loadOnlinePlayers(true));
function rememberLiveMeetOrigin(){
 if(player&&!liveMeetOrigin){
  const keep=neighborhood?.placement??dinoPlacementSnapshot();
  liveMeetOrigin={x:neighborhood?keep.worldX:player.x,y:player.y,facing:player.flipX,placement:keep,pending:true};
 }
}
function returnFromLiveMeet(keepPanel=false,keepWorld=false){
 leaveGuestShelter();invitedShelter=false;resumeGuestShelter=false;
 const origin=liveMeetOrigin,wasTerrain=!!liveMeetVisit?.terrain;if(neighborhood)leaveNeighborhood();liveMeetVisit=null;if(!keepWorld)worldMeetInvite=null;liveMeetOrigin=null;dinoMeetFocus=null;
 if(wasTerrain)refreshSceneShelter();
 updateDinoMeetStatus('');if(keepPanel!==true)closeSocialHub();
 if(origin&&player?.active){
  const keep=origin.placement,inside=keep.homeInside;
  ({placeChangedAt,insideWorldX,homeReturnX}=keep);savedWorldX=keep.worldX;
  setPlotScenePlacement(inside?origin.x:outdoorSpawnX(origin.x),inside?origin.y:OUTDOOR_SPAWN_Y,inside,keep.isSleeping);
  player.setFlipX(origin.facing);refreshMood();saveProgress();
 }
 connectLive(WORLD_LIVE_REQUEST,true);
}
$('#returnOwnPublicWorld')?.addEventListener('click',returnFromLiveMeet);
$('#dinoMeetReturn')?.addEventListener('click',()=>liveMeetVisit?.terrain?returnConnectedLand():returnFromLiveMeet());
function updateDinoMeetStatus(line){
 const panel=$('#dinoMeetStatus');if(!panel)return;
 const gift=$('#doorVisitGift');if(gift)gift.hidden=!(line&&guestShelter&&liveMeetVisit?.terrain?.door);
 const prank=$('#liveVisitPrank');if(prank)prank.hidden=!(line&&liveMeetVisit&&!liveMeetVisit.pending&&liveSocket?.readyState===1);
 panel.hidden=!line;const text=$('#dinoMeetStatusText');if(text.textContent!==line)text.textContent=line;
}
function syncLiveMeetGuide(){
 if(activeConnectedLand()&&!guestShelter&&player?.active){updateDinoMeetStatus('🌿 Tierra de '+activeConnectedLand().name+' · '+activeMapZone(player.x));return;}
 if(!dinoMeetFocus||!player?.active||guestShelter)return;
 const uid=dinoMeetFocus.uid,peer=livePeers[uid],name=dinoMeetFocus.name;
 if(!livePeerVisible(peer,uid,performance.now())){
  updateDinoMeetStatus(canEnterGuestShelter()?'🏡 Pulsa «Entrar a su refugio» para entrar.':'📍 '+name+' no está en el camino ahora.');return;
 }
 const x=livePeerSceneX(peer),delta=x-player.x,zone=roadSide(x)?'Camino vecinal':activeMapZone(x);
 updateDinoMeetStatus((Math.abs(delta)<175?'📍 Cerca de ':delta<0?'⬅️ ':'➡️ ')+name+' · '+zone);
}
function applyDinoMeetSpot(m,instant=false){
 if(!m?.meet||!liveMeetOrigin||!player?.active)return;
 const fromInvite=!!worldMeetInvite;
 if(fromInvite)invitedShelter=m.meet.shelterAccess===true;
 const indoor=m.meet.inside===true,shouldResume=resumeGuestShelter&&canEnterGuestShelter();
 const fresh=!!(liveMeetVisit?.pending||fromInvite&&liveMeetOrigin.pending);
 if(!fresh&&!shouldResume){
  if(indoor&&canEnterGuestShelter()&&!homeInside)updateDinoMeetStatus('🏡 Pulsa «Entrar a su refugio» para entrar.');
  return;
 }
 const x=indoor?HOME_DOOR_X/WORLD_W*100:Number(m.meet.x);
 const road=!indoor&&Number.isFinite(m.meet.road)&&Math.abs(m.meet.road)<=WORLD_W+ROAD_WORLD_LIMIT&&roadSide(m.meet.road)?m.meet.road:null;
 if(!Number.isFinite(x)||x<0||x>100)return;
 if(!instant&&liveMeetVisit?.terrain&&liveMeetVisit.pending&&!shouldResume){
  const visit=liveMeetVisit;if(visit.rollingIn)return;visit.rollingIn=true;
  softRoadHandoff(sceneRef,()=>{if(liveMeetVisit===visit&&visit.pending)applyDinoMeetSpot(m,true);});return;
 }
 if(liveMeetVisit)liveMeetVisit.pending=false;
 liveMeetOrigin.pending=false;resumeGuestShelter=false;
 if(liveMeetVisit?.terrain?.door&&fresh&&!shouldResume){
  leaveNeighborhood();setPlotScenePlacement(HOME_DOOR_X,OUTDOOR_SPAWN_Y,false);
  updateDinoMeetStatus('🚪 Entrando al refugio de '+liveMeetVisit.terrain.name+'…');enterGuestShelter();return;
 }
 if(road!==null&&!shouldResume){
  if(liveMeetVisit){liveMeetVisit.roadAccess=true;liveMeetVisit.terrain=null;}
  const side=roadSide(road),direction=roadSign(side),near=roadX(side,Math.max(20,roadDistance(side,road)-85));
  leaveNeighborhood();mountStreetScenery(sceneRef,near,true);setPlotScenePlacement(near,OUTDOOR_SPAWN_Y,false);
  player.setFlipX(direction<0);syncWalkingRoad(sceneRef);
  if(typeof m.meet.uid==='string')dinoMeetFocus={uid:m.meet.uid,name:m.meet.name};
  notePetInteraction();saveProgress();syncLiveMeetGuide();return;
 }
 const land=activeConnectedLand();
 if(land){
  const exterior=m.meet.exterior;
  land.look=connectedLandLook(exterior)??land.look;
  land.tree=['soil','sapling','young','mature'].includes(exterior?.tree)?exterior.tree:null;
  refreshSceneShelter();
  if(fresh&&!shouldResume){
   const toRight=land.road.side==='right',edge=toRight?NEIGHBOR_SAFE_EDGE:WORLD_W-NEIGHBOR_SAFE_EDGE;
   leaveNeighborhood();mountStreetScenery(sceneRef,edge,true);
   setPlotScenePlacement(edge,OUTDOOR_SPAWN_Y,false);player.setFlipX(!toRight);
   notePetInteraction();saveProgress();syncLiveMeetGuide();return;
  }
 }
 const near=indoor||shouldResume?HOME_DOOR_X:outdoorSpawnX(Math.max(80,Math.min(WORLD_W-80,x*WORLD_W/100+(x>96?-95:95))));
 setPlotScenePlacement(near,OUTDOOR_SPAWN_Y,false);
 notePetInteraction();saveProgress();
 if(typeof m.meet.uid==='string')dinoMeetFocus={uid:m.meet.uid,name:m.meet.name};
 if((indoor||shouldResume)&&canEnterGuestShelter()){updateDinoMeetStatus('🚪 Abriendo el refugio de '+m.meet.name+'…');enterGuestShelter();}
 else updateDinoMeetStatus(indoor?'📍 Estás frente al refugio. No tienes permiso para entrar.':'📍 Llegaste cerca de '+m.meet.name+' · '+activeMapZone(near));
}

setInterval(()=>{loadOnlineMeetInbox();loadFriendInbox();loadPlotInbox();void refreshDinoNursery();if(canShowGlobalOnline())loadOnlinePlayers();},7500);
let dinoVisitSearchRun=0;
function visitSearchStatus(text){
 const note=$('#visitSearchStatus');if(note){note.hidden=!text;note.textContent=text;}
}
$('#visitSearchName')?.addEventListener('input',()=>{
 dinoVisitSearchRun++;
 $('#visitSearch')?.removeAttribute('aria-busy');$('#visitSearchResults')?.replaceChildren();visitSearchStatus('');
});
$('#visitSearch')?.addEventListener('submit',async event=>{
 event.preventDefault();
 const form=event.currentTarget,input=$('#visitSearchName'),box=$('#visitSearchResults');
 const name=input?.value.trim();
 if(!name||!box)return;
 if(!capuOnlineAccount()){visitSearchStatus('Conecta tu cuenta de CapuRex para visitar otras Tierras.');return;}
 const run=++dinoVisitSearchRun;
 form.setAttribute('aria-busy','true');box.replaceChildren();visitSearchStatus('Buscando…');
 input.blur();
 try{
  const {pets}=await socialApi('/api/friends/search?name='+encodeURIComponent(name));
  if(run!==dinoVisitSearchRun)return;
  const matches=(Array.isArray(pets)?pets:[]).filter(p=>/^[a-f0-9]{20}$/i.test(p.id??'')).slice(0,6);
  visitSearchStatus(matches.length===0?'No encontré una Tierra visitable con ese nombre. Revisad el nombre y sus permisos.':
   matches.length>1?'Hay varias mascotas con ese nombre. Comprueba el sexo y la etapa antes de visitar.':'');
  for(const pet of matches){
   const item=document.createElement('article'),description=document.createElement('div'),title=document.createElement('b'),detail=document.createElement('small');
   title.textContent=socialPetLabel(pet);detail.textContent=[pet.species,pet.stage].filter(Boolean).join(' · ');
   description.append(title,detail);
   const visit=makeSocialButton('Visitar Tierra',async()=>{
    visitSearchStatus('');
    await goToPublicExterior(pet,visitSearchStatus);
   });
   visit.setAttribute('aria-label','Ir a la Tierra de '+socialPetLabel(pet)+(detail.textContent?', '+detail.textContent:''));
   item.append(description,visit);box.append(item);
  }
 }catch(err){if(run===dinoVisitSearchRun)visitSearchStatus('No pude buscar ahora. Vuelve a pulsar Buscar.');}
 finally{if(run===dinoVisitSearchRun)form.removeAttribute('aria-busy');}
});
async function enterFriendRefuge(friend,gate){
 if(!gate?.neighbor?.canEnter||neighborhood!==gate.road||liveMeetVisit)return;
 const trip=++outsideNavigation;
 const quote=await socialApi('/api/meet/visit?target='+encodeURIComponent(friend.id));
 if(trip!==outsideNavigation||neighborhood!==gate.road||Math.abs(logicalRoadX()-gate.border)>115)return;
 if(quote?.price!==0){toast('Este refugio solo se abre a las mascotas amigas.');return;}
 const terrain={name:quote.owner.name,look:gate.neighbor.verifiedLook?connectedLandLook({...gate.neighbor,color:gate.neighbor.palette}):null,
  road:snapshotRoad(gate.road),border:gate.border,door:true};
 clearMeetNavigation();closeSocialHub();exitParcelView(sceneRef,true);rememberLiveMeetOrigin();
 leaveGuestShelter();invitedShelter=false;resumeGuestShelter=false;worldMeetInvite=null;
 const visit=liveMeetVisit={target:friend.id,entry:crypto.randomUUID(),pending:true,terrain,price:0};
 setTimeout(()=>{
  if(liveMeetVisit!==visit||!visit.pending||hiddenAt)return;
  toast('No se pudo abrir el refugio. Puedes seguir por el camino.');returnConnectedLand();
 },16000);
 updateDinoMeetStatus('Abriendo el refugio de '+quote.owner.name+'…');
 connectLive(WORLD_LIVE_REQUEST,true);
}
function closePlotConfirm(){const panel=$('#plotVisitConfirm');if(panel)panel.hidden=true;syncTelegramBackButton();}
async function plotPrank(kind){
 const actualVisit=liveMeetVisit&&!liveMeetVisit.pending&&liveSocket?.readyState===1?liveMeetVisit:null;
 const target=actualVisit?.target||(liveRoom.startsWith('plot:')&&liveRoom!=='plot:mine'?liveRoom.slice(5):null);
 const entry=actualVisit?.entry||liveEntryId;
 if(!target||!entry)throw Error('Primero visita la Tierra de otra mascota.');
 await convertLegacyMedals();
 const out=await socialApi('/api/visit',{target,action:kind,request_id:crypto.randomUUID(),entry_id:entry});
 if(out.wallet){walletRevision++;walletBalance=out.wallet;walletFresh=true;updateHud();updateWalletSummary();}
 toast('⭐ '+out.message);
}
async function confirmPlotPrank(kind){
 const box=$('#plotVisitConfirm');
 const catalog=shelterShop?.ok?shelterShop:await loadShelterShop();
 if(catalog?.admin_free===true){await plotPrank(kind).catch(e=>toast(e.message));return;}
 $('#plotVisitDetails').textContent=(kind==='mess'?'Dejar una caca':'Gastar una broma')+' cuesta 1 ⭐ ganada jugando. Si no admite bromas, no se cobra.';
 $('#plotVisitNo').onclick=closePlotConfirm;
 $('#plotVisitYes').onclick=()=>{if(box.hidden)return;closePlotConfirm();plotPrank(kind).catch(e=>toast(e.message));};
 box.hidden=false;syncTelegramBackButton();$('#plotVisitYes').focus();
}
function openGuestNote(){
 if(liveSocket?.readyState!==1||!liveEntryId||!liveRoom.startsWith('plot:')||liveRoom==='plot:mine'){toast('🏡 Entra primero en la Tierra que quieres visitar.');return;}
 const panel=$('#plotGuestPanel');if(!panel)return;
 $('#plotGuestText').value='';panel.hidden=false;syncTelegramBackButton();
}
function closeGuestNote(){
 const panel=$('#plotGuestPanel');if(panel)panel.hidden=true;syncTelegramBackButton();
}
let guestNoteBusy=false,pendingGuestNote=null;
async function sendGuestNote(kind){
 if(guestNoteBusy||liveSocket?.readyState!==1||!liveEntryId||!liveRoom.startsWith('plot:')||liveRoom==='plot:mine')return;
 const text=kind==='note'?$('#plotGuestText').value.trim():'',target=liveRoom.slice(5);
 if(kind==='note'&&!text){toast('Escribe una nota antes de dejarla.');return;}
 if(!pendingGuestNote||pendingGuestNote.entry_id!==liveEntryId||pendingGuestNote.kind!==kind||pendingGuestNote.text!==text)pendingGuestNote={target,entry_id:liveEntryId,request_id:crypto.randomUUID(),kind,text};
 guestNoteBusy=true;
 try{
  await socialApi('/api/plot/note',pendingGuestNote);pendingGuestNote=null;
  closeGuestNote();toast(kind==='compliment'?'✨ Piropo dejado.':kind==='affection'?'💚 Dejaste un abrazo.':'💌 Nota dejada en esta Tierra.');
 }catch(e){toast(e.message);}
 finally{guestNoteBusy=false;}
}
const plotLogVerbs={greet:'te saludó desde el camino vecinal',knock:'ha tocado a tu puerta',gift:'te dejó un ramo de flores',apple:'te regaló una manzana',entry:'visitó tu Tierra',mess:'dejó una caca',scare:'gastó una broma',note:'dejó una nota',compliment:'dejó un piropo',affection:'te mandó cariño'};
let plotInboxUnread=0,plotInboxPending=null,plotInboxEvents=[],plotInboxReady=false,plotInboxSeen=new Set();
let inboxRequestCheckFailed=false,plotInboxWrite=null,plotSeenTimer=null,plotRowObserver=null;
const plotVisibleSince=new Map();
function inboxBadgeState({messages=0,news=0,friends=0,invites=0}={}){
 const unread=messages+news,pending=friends+invites;
 return {unread,pending,total:unread+pending};
}
function syncInboxSummary(unread,pending){
 const summary=$('#inboxQuickSummary'),requests=$('#inboxPendingSection');
 if(summary){
  const summaryText=[unread?unread+' sin leer':'',pending?pending+' por responder':''].filter(Boolean).join(' · ');
  const line=summaryText||(!capuOnlineAccount()?'Conecta tu cuenta para ver los avisos.':inboxRequestCheckFailed?'No se pudieron comprobar las solicitudes.':plotInboxReady&&inboxPrimed&&friendInboxResponse?'Estás al día.':'Cargando avisos…');
  if(summary.textContent!==line)summary.textContent=line;
 }
 if(requests)requests.hidden=!pending;
 const mark=$('#plotInboxRead');if(mark)mark.hidden=!plotInboxUnread;
}
function resetPlotSeen(){
 clearTimeout(plotSeenTimer);plotSeenTimer=null;
 plotVisibleSince.clear();
 plotRowObserver?.disconnect();plotRowObserver=null;
}
function schedulePlotSeen(){
 if(plotSeenTimer||!plotVisibleSince.size||!friendInboxOpen()||document.hidden||hiddenAt)return;
 const earliest=Math.min(...plotVisibleSince.values());
 plotSeenTimer=setTimeout(()=>{
  plotSeenTimer=null;
  if(!friendInboxOpen()||document.hidden||hiddenAt){resetPlotSeen();return;}
  const now=performance.now(),ids=[];
  for(const [id,since] of plotVisibleSince)if(now-since>=850){ids.push(id);plotVisibleSince.delete(id);}
  if(ids.length)void markPlotInboxRead(ids,false);
  schedulePlotSeen();
 },Math.max(40,850+earliest-performance.now()));
}
function watchVisiblePlotRows(){
 resetPlotSeen();
 if(!friendInboxOpen()||document.hidden||hiddenAt||!plotInboxUnread||typeof IntersectionObserver!=='function')return;
 const root=$('#socialInboxPanel'),box=$('#plotInboxEvents');
 if(!root||!box)return;
 plotRowObserver=new IntersectionObserver((entries,observer)=>{
  if(observer!==plotRowObserver||!friendInboxOpen()||document.hidden||hiddenAt)return;
  for(const entry of entries){
   const id=entry.target.dataset.plotNoticeId;
   if(!id)continue;
   if(entry.isIntersecting&&entry.intersectionRatio>=.65){
    if(!plotVisibleSince.has(id))plotVisibleSince.set(id,performance.now());
   }else plotVisibleSince.delete(id);
  }
  schedulePlotSeen();
 },{root,threshold:[.65]});
 for(const row of box.querySelectorAll('li[data-unread=true][data-plot-notice-id]'))plotRowObserver.observe(row);
}
async function markPlotInboxRead(ids=null,explicit=true){
 const button=$('#plotInboxRead');
 if(!capuOnlineAccount()||hiddenAt||document.hidden)return false;
 const already=plotInboxWrite;
 if(already)await already;
 if(plotInboxPending)await plotInboxPending;
 // Recheck the lock after each await; an observer and a manual tap can wake together.
 if(plotInboxWrite)return markPlotInboxRead(ids,explicit);
 const wanted=ids?new Set(ids):null;
 const read=plotInboxEvents.filter(v=>v.read===false&&(!wanted||wanted.has(v.id))).map(v=>v.id).filter(Boolean).slice(0,40);
 if(!read.length)return true;
 if(button)button.disabled=true;
 const job=plotInboxWrite=socialApi('/api/plot/activity',{read}).then(r=>{
  if(!Array.isArray(r.events))throw Error('No se pudieron marcar los avisos.');
  renderPlotInbox(r.events);return true;
 }).catch(()=>{
  if(explicit&&$('#plotInboxSummary'))$('#plotInboxSummary').textContent='No pude marcar los avisos. Prueba otra vez.';
  return false;
 }).finally(()=>{
  if(plotInboxWrite===job)plotInboxWrite=null;
  if(button)button.disabled=false;
 });
 return job;
}

function renderPlotInbox(events){
 const unread=events.filter(e=>e.read===false);
 if(plotInboxReady&&unread.some(e=>!plotInboxSeen.has(e.id)&&e.kind==='apple'))void loadWallet();
 plotInboxSeen=new Set(unread.map(e=>e.id));plotInboxReady=true;plotInboxEvents=events;
 plotInboxUnread=unread.length;updateFriendInboxBell();
 const summary=$('#plotInboxSummary'),box=$('#plotInboxEvents');
 if(summary)summary.textContent=unread.length?unread.length+(unread.length===1?' aviso sin leer':' avisos sin leer'):'Sin avisos de tu Tierra por leer.';
 if(box&&renderPlotList(box,events,true))watchVisiblePlotRows();
}
function renderPlotList(list,events,showDoor=true){
 const content=JSON.stringify(events.map(({read,...item})=>item)),complete=JSON.stringify(events);
 if(list.dataset.events===complete)return false;
 list.dataset.events=complete;
 const unread=new Set(events.filter(e=>e.read===false).map(e=>e.id));
 if(list.dataset.plotContent===content&&list.children.length){
  // Read receipts must not remove the nodes underneath an ongoing swipe.
  for(const row of list.children)if(row.dataset.plotNoticeId)
   row.dataset.unread=String(unread.has(row.dataset.plotNoticeId));
  return true;
 }
 const scroll=list.closest('#socialInboxPanel'),scrollTop=scroll?.scrollTop??0,top=scroll?.getBoundingClientRect().top??0;
 const anchor=scrollTop>8?[...list.children].find(r=>r.dataset.plotNoticeId&&r.getBoundingClientRect().bottom>top):null;
 const anchorId=anchor?.dataset.plotNoticeId,anchorY=anchor?.getBoundingClientRect().top;
 const priorFocus=list.contains(document.activeElement)?document.activeElement.closest('li')?.dataset.plotNoticeId:null;
 list.dataset.plotContent=content;
 const bodyList=document.createDocumentFragment(),clock=new Intl.DateTimeFormat('es',{dateStyle:'short',timeStyle:'short'});
 for(const item of events){
  const li=document.createElement('li'),from=document.createElement('b'),body=document.createElement('span');
  from.textContent=(item.kind==='gift'?'💐 ':item.kind==='apple'?'🍎 ':item.kind==='note'?'✉️ ':'')+item.from+' ';
  body.textContent=(plotLogVerbs[item.kind]||'dejó un detalle')+(['note','compliment','affection'].includes(item.kind)&&item.text?' · '+item.text:'');
  li.append(from,body);if(Number.isFinite(item.at)){const ts=document.createElement('small');ts.textContent=' · '+clock.format(item.at);li.append(ts);}
  if(item.id){li.dataset.plotNoticeId=item.id;li.dataset.unread=String(unread.has(item.id));}
  if(showDoor&&item.door)li.append(makeSocialButton('Hablar en privado',async()=>{
   await refreshPrivateInbox(true);
   const peer=inboxFriends.find(p=>p.friendId===item.door);
   if(item.id)void markPlotInboxRead([item.id]);
   if(peer)openPrivateChat(peer.uid);else toast('Esta conversación ya no está disponible.');
  }));
  bodyList.append(li);
 }
 if(!bodyList.children.length){const li=document.createElement('li');li.textContent='No hay visitas ni detalles en los últimos 7 días.';bodyList.append(li);}
 list.replaceChildren(bodyList);
 if(scroll&&scrollTop>8){
  const replacement=anchorId?[...list.children].find(r=>r.dataset.plotNoticeId===anchorId):null;
  scroll.scrollTop=replacement&&Number.isFinite(anchorY)?scroll.scrollTop+replacement.getBoundingClientRect().top-anchorY:scrollTop;
 }
 if(priorFocus)[...list.children].find(r=>r.dataset.plotNoticeId===priorFocus)?.querySelector('button')?.focus({preventScroll:true});
 return true;
}

function loadPlotInbox(force=false){
 if(hiddenAt||document.hidden||!capuOnlineAccount()||!force&&!onlineRegistered)return Promise.resolve(false);
 if(plotInboxWrite)return plotInboxWrite;
 if(plotInboxPending)return plotInboxPending;
 plotInboxPending=socialApi('/api/plot/activity').then(data=>{
  if(!Array.isArray(data.events))return false;
  renderPlotInbox(data.events);return true;
 }).catch(()=>{if(!plotInboxReady&&$('#plotInboxSummary'))$('#plotInboxSummary').textContent='No se pudieron cargar los avisos. Pulsa Actualizar.';return false;}).finally(()=>{plotInboxPending=null;});
 return plotInboxPending;
}
async function loadMyPlotNotes(){
 const list=$('#plotMyNotes');if(!list||!capuOnlineAccount())return;
 if(await loadPlotInbox(true))renderPlotList(list,plotInboxEvents);
 else list.textContent='No se pudo cargar la actividad de tu Tierra.';
}
$('#plotInboxRead')?.addEventListener('click',()=>void markPlotInboxRead());
$('#jumpToPlotInbox')?.addEventListener('click',()=>{
 const panel=$('#socialInboxPanel'),target=$('#plotInboxTitle');if(!panel||!target)return;
 panel.scrollTop+=target.getBoundingClientRect().top-panel.getBoundingClientRect().top-6;
 target.focus({preventScroll:true});
});
document.addEventListener('visibilitychange',()=>{if(document.hidden)resetPlotSeen();else if(friendInboxOpen())watchVisiblePlotRows();});
function drawShelterGift(scene){
 const gift=(guestShelter?guestShelter.giftAt:plotInboxEvents.find(e=>e.kind==='gift')?.at)||0;
 const show=homeInside&&gift>0&&!decorMode();
 if(!show){scene.noticeBouquet?.destroy();scene.noticeBouquet=null;return;}
 if(scene.noticeBouquet)return;
 const x=ROOM_PICTURE.cx+180,y=roomPetTargetY(scene)+17,art=scene.add.graphics().setPosition(x,y).setDepth(4.7);
 art.fillStyle(0x548047,1);art.fillEllipse(-7,-12,14,7);art.fillEllipse(8,-16,14,7);
 art.fillStyle(0xe4c090,1);art.fillTriangle(-15,-19,16,-19,1,7);
 for(const [a,b,color] of [[-10,-24,0xf08797],[1,-31,0xffac78],[11,-24,0xcc92ee]]){
  art.fillStyle(color,1);for(let n=0;n<5;n++)art.fillCircle(a+Math.cos(n*1.257)*5,b+Math.sin(n*1.257)*5,4.4);
  art.fillStyle(0xffe684,1);art.fillCircle(a,b,3.8);
 }
 scene.noticeBouquet=art;
}
function renderPlotVisitTools(){
 const remoteRequested=liveRoom.startsWith('plot:'),guest=remoteRequested&&liveRoom!=='plot:mine',arrived=!!plotReturn&&liveSocket?.readyState===1;
 const x=$('#visitPlotTools');if(x)x.hidden=!remoteRequested;
 const label=$('#visitPlotLabel');if(label)label.textContent=guest?'Tierra de '+livePlotLabel:'Mi Tierra';
 for(const id of ['plotMess','plotScare','plotLeaveNote']){const button=$('#'+id);if(button)button.hidden=!guest||!arrived;}
 const exit=$('#plotPublicExit');if(exit)exit.textContent=arrived?'Volver a mi plaza':'Cancelar y volver a mi plaza';
}
function nurseryLine(baby){
 const line=document.createElement('div'),icon=baby.stage==='Huevo'?'🥚':'🦕';
 line.textContent=baby.stage==='Huevo'?icon+' Huevo · '+(baby.hatch_at>Date.now()?'abre en '+Math.max(1,Math.ceil((baby.hatch_at-Date.now())/3600000))+' h':'a punto de abrir'):
  icon+' '+baby.name+' · '+baby.stage+(baby.age_days?' · '+baby.age_days+' d':'');
 for(const [name,value] of [['Color',baby.color],['Manchas',baby.markings]]){
  if(!/^#[a-f0-9]{6}$/i.test(value||''))continue;
  const dot=document.createElement('span');dot.className='nursery-color-dot';dot.title=name;dot.setAttribute('aria-label',name+' heredado');dot.style.backgroundColor=value;line.append(dot);
 }
 return line;
}
async function refreshDinoNursery(force=false){
 if(!capuOnlineAccount()||hiddenAt||(!onlineRegistered&&!force)||nurseryRequest||!force&&Date.now()-nurseryLastFetch<24000)return nurseryRequest;
 nurseryLastFetch=Date.now();
 nurseryRequest=socialApi('/api/social/family?view=home').then(data=>{
  if(!Array.isArray(data.requests)||!Array.isArray(data.babies))return;
  const news=Array.isArray(data.news)?data.news:[];
  nurseryPendingCount=data.requests.length;nurseryNewsCount=news.length;nurseryBabies=data.babies;updateFriendInboxBell();
  const sig=JSON.stringify(data);if(nurserySignature===sig)return;nurserySignature=sig;
  const inbox=$('#familyInboxList');
  if(inbox){inbox.replaceChildren();for(const e of data.requests){
   const answer=async action=>{await socialApi('/api/social/family',{target:e.target,action,request_id:e.request_id});toast(action==='accept'?'🥚 ¡Tenéis un huevo en el nido!':'Propuesta descartada.');await refreshDinoNursery(true);};
   inbox.append(onlinePetCard({name:e.name+' propone tener un huevo'},[makeSocialButton('Aceptar el huevo',()=>answer('accept')),makeSocialButton('Ahora no',()=>answer('decline'))]));
  }}
  const nurseryNews=$('#familyNews'),newsList=$('#familyNewsList');
  if(nurseryNews&&newsList){
   nurseryNews.hidden=!news.length;newsList.replaceChildren();
   for(const e of news){
    const name=e.phase==='egg'?'🥚 Hay un huevo nuevo en tu refugio.':'🐣 ¡Ha nacido '+e.name+'!';
    newsList.append(onlinePetCard({name},[makeSocialButton('Marcar como visto',async()=>{
     await socialApi('/api/social/family',{action:'notice_read',request_id:e.id,phase:e.phase});await refreshDinoNursery(true);
    })]));
   }
  }
  const panel=$('#dinoNurseryPanel'),box=$('#dinoNurseryList');
  if(panel&&box){panel.hidden=!nurseryBabies.length;box.replaceChildren(...nurseryBabies.map(nurseryLine));}
 }).catch(()=>{}).finally(()=>{nurseryRequest=null;});
 return nurseryRequest;
}
function drawDinoNursery(scene){
 const current=homeInside&&!guestShelter&&!invitedShelter&&!decorMode()?nurseryBabies[0]:null;
 const equipped=nurseryCosmeticsActive(),sig=current?[current.id,current.stage,current.color,current.markings,...equipped].join('-'):'';
 if(scene.nurseryArt&&scene.nurseryArtKey===sig)return;
 scene.nurseryArt?.destroy();scene.nurseryArt=null;scene.nurseryArtKey=sig;
 if(!current)return;
 const x=ROOM_PICTURE.cx-151,y=roomPetTargetY(scene)+54,art=scene.add.graphics().setPosition(x,y).setDepth(4.5);
 const skin=hexColor(current.color),marks=hexColor(current.markings);
 art.fillStyle(0x563e33,.26);art.fillEllipse(0,8,66,13);
 art.fillStyle(0x976239,1);art.fillEllipse(0,2,61,24);
 art.lineStyle(3,0xd1a66d,.87);for(let i=-2;i<=2;i++)art.lineBetween(i*9,8,i*9+8,15);
 if(current.stage==='Huevo'){
  art.fillStyle(0xffeed1,1);art.fillEllipse(0,-17,31,43);
  art.fillStyle(skin,.88);art.fillCircle(5,-11,4.2);art.fillCircle(-5,-21,3.8);art.fillCircle(3,-27,2.4);
 }else{
  art.fillStyle(skin,1);art.fillEllipse(-5,-13,31,22);art.fillEllipse(11,-28,28,25);
  art.fillTriangle(-10,-19,-31,-11,-10,-8);art.fillEllipse(1,-5,13,7);art.fillEllipse(18,-22,14,9);
  art.fillStyle(marks,.9);art.fillCircle(-7,-16,3);art.fillCircle(-15,-13,2.5);
  art.fillStyle(0x244138,1);art.fillCircle(17,-29,3);art.fillStyle(0xfff9e3,1);art.fillCircle(18,-30,1);
 }
 paintNurseryCosmetics(art,equipped);
 scene.nurseryArt=art;
}
function paintNurseryCosmetics(g,ids){
 if(ids.includes('nursery_quilt')){
  g.fillStyle(0x567eb0,.98);g.fillRoundedRect(-21,2,43,12,4);
  g.fillStyle(0x95bdcf,.94);g.fillEllipse(0,3,44,7);
  for(const [x,y] of [[-13,6],[1,8],[14,6]]){
   g.fillStyle(0xf6efda,1);g.fillEllipse(x,y,7,3);g.fillCircle(x-1,y-1,2.1);
  }
  g.lineStyle(1,0x354c7b,.9);g.lineBetween(-17,12,18,12);
 }
 if(ids.includes('nursery_plush')){
  const x=-42;
  g.fillStyle(0x3e463f,.20);g.fillEllipse(x,9,23,5);
  g.fillStyle(0x7aa68b,1);g.fillEllipse(x,0,20,13);g.fillEllipse(x+7,-7,14,13);
  g.fillStyle(0xa6c49c,1);g.fillEllipse(x+1,-9,10,14);
  g.fillStyle(0xf1dbac,1);g.fillTriangle(x+7,-10,x+12,-11,x+10,-16);g.fillTriangle(x+11,-6,x+16,-7,x+12,-9);
  g.fillStyle(0x2d4943,1);g.fillCircle(x+9,-7,1.3);
 }
 if(ids.includes('nursery_mobile')){
  g.lineStyle(1.7,0xa88b5c,1);g.lineBetween(19,-35,19,-68);g.lineBetween(19,-68,-17,-66);
  for(const [x,y] of [[-14,-53],[0,-46],[13,-51]]){
   g.lineStyle(.85,0xbd9e62,.95);g.lineBetween(x,-66,x,y);
   g.fillStyle(0xf3cb79,1);
   if(x===0){g.fillCircle(x,y+3,4);g.fillStyle(0xc5ac69,1);g.fillCircle(x+2,y+2,2.7);}
   else{g.fillTriangle(x-3,y+3,x,y-1,x+3,y+3);g.fillTriangle(x-3,y+1,x,y+5,x+3,y+1);}
  }
 }
 if(ids.includes('nursery_lamp')){
  const x=43,y=-9;
  for(let i=4;i>0;i--){g.fillStyle(0xffcf70,.035+i*.009);g.fillCircle(x,y,5+i*4);}
  g.fillStyle(0x6a764c,1);g.fillRoundedRect(x-9,y-7,18,21,5);
  g.fillStyle(0xffd877,1);g.fillRoundedRect(x-6,y-4,12,14,4);
  g.lineStyle(1,0xe29d4f,.9);g.lineBetween(x,y-3,x,y+9);
  g.fillStyle(0xfff0a3,1);g.fillCircle(x-2,y+2,1.5);g.fillCircle(x+3,y+5,1.1);
 }
}
function createNurseryShopPreview(id){
 const box=document.createElement('figure');box.className='nursery-shop-preview';
 const canvas=document.createElement('canvas');canvas.width=220;canvas.height=132;canvas.setAttribute('role','img');canvas.setAttribute('aria-label','Vista previa: '+DINO_NURSERY_COSMETICS[id].name);
 const c=canvas.getContext('2d');if(!c)return box;
 c.translate(110,97);c.scale(1.18,1.18);
 const color=(n,a)=>'rgba('+((n>>16)&255)+','+((n>>8)&255)+','+(n&255)+','+a+')';
 const g={fillStyle:(n,a)=>c.fillStyle=color(n,a),lineStyle:(sw,n,a)=>{c.lineWidth=sw;c.strokeStyle=color(n,a);},
 fillCircle:(x,y,r)=>{c.beginPath();c.arc(x,y,r,0,Math.PI*2);c.fill();},
 fillEllipse:(x,y,w,h)=>{c.beginPath();c.ellipse(x,y,w/2,h/2,0,0,Math.PI*2);c.fill();},
 lineBetween:(x,y,u,v)=>{c.beginPath();c.moveTo(x,y);c.lineTo(u,v);c.stroke();},
 fillTriangle:(x,y,u,v,a,b)=>{c.beginPath();c.moveTo(x,y);c.lineTo(u,v);c.lineTo(a,b);c.closePath();c.fill();},
 fillRoundedRect:(x,y,w,h,r)=>{c.beginPath();if(c.roundRect)c.roundRect(x,y,w,h,r);else c.rect(x,y,w,h);c.fill();}};
 g.fillStyle(0x594e46,.32);g.fillEllipse(0,8,66,13);g.fillStyle(0x976239,1);g.fillEllipse(0,2,61,24);
 g.fillStyle(0x9ebd84,1);g.fillEllipse(-5,-13,31,22);g.fillEllipse(11,-28,28,25);
 g.fillStyle(0x32433a,1);g.fillCircle(17,-29,3);g.fillStyle(0xf9eed8,1);g.fillCircle(18,-30,1);
 paintNurseryCosmetics(g,[...new Set([...nurseryCosmeticsActive(),id])]);
 const desc=document.createElement('figcaption');desc.textContent='Vista previa en tu nido. Solo decorativo.';
 box.append(canvas,desc);return box;
}
function initDinoLookControls(){
 const panel=$('#dinoAppearancePanel'),select=$('#dinoLookColor'),custom=$('#dinoLookCustom'),apply=$('#dinoLookApply'),msg=$('#dinoLookStatus');
 if(!panel||!select||!custom||!apply||!msg)return;
 const options=[...new Map([...document.querySelectorAll('#colors [data-color]')].map(b=>[b.dataset.color,b.getAttribute('aria-label')])).entries()];
 select.replaceChildren(...options.map(([hex,title])=>new Option(title,hex)),new Option('Personalizado','custom'));
 const reset=()=>{custom.value=color;select.value=options.some(([k])=>k===color)?color:'custom';};
 panel.addEventListener('toggle',()=>{if(panel.open)reset();});
 select.addEventListener('change',()=>{if(select.value!=='custom')custom.value=select.value;});
 custom.addEventListener('input',()=>{select.value=options.some(([k])=>k===custom.value)?custom.value:'custom';});
 apply.addEventListener('click',async()=>{
  if(apply.disabled||cloudRestorePending||!gameStarted||capuSyncMode==='hold')return;
  const next=custom.value.toLowerCase();if(!/^#[a-f0-9]{6}$/.test(next))return;
  if(next===color){msg.textContent='Ese ya es su color.';return;}
  apply.disabled=true;msg.textContent='';
  try{
   if(capuOnlineAccount()){if(!onlineRegistered)throw Error('Conecta tu partida para guardar el color.');await socialApi('/api/social/look',{color:next});}
   color=next;saveProgress();if(!capuSyncActive)saveCreation();
   reflectRestoredCreation();refreshDinoAppearance(true);updateHud();reset();msg.textContent='Color guardado.';
  }catch(e){msg.textContent=e.message;}finally{apply.disabled=false;}
 });
 reset();
}
async function renderDinoFamily(box,friend){
 try{
  const family=await socialApi('/api/social/family?target='+encodeURIComponent(friend.id));
  box.replaceChildren();
  const summary=document.createElement('p');
  summary.textContent='💞 Cariño: '+family.affection+' / '+family.next_threshold+' para otro bebé. Jugar juntos suma cariño y no se gasta.';
  if(!family.babies.length)summary.textContent='💞 Cariño: '+family.affection+' / '+family.next_threshold+' para el primer bebé. Jugar juntos suma cariño.';
  box.append(summary);
  for(const baby of family.babies)box.append(nurseryLine(baby));
  if(!family.active)return;
  const actions=document.createElement('div');actions.className='dino-social-buttons';
  const action=async(kind,id)=>{await socialApi('/api/social/family',{target:friend.id,action:kind,request_id:id});if(kind==='accept')toast('🥚 ¡Tenéis un huevo en el nido!');await Promise.all([renderDinoFamily(box,friend),refreshDinoNursery(true)]);};
  if(family.pending?.direction==='incoming'){if(family.both_adult)actions.append(makeSocialButton('Aceptar el huevo',()=>action('accept',family.pending.request_id)));actions.append(makeSocialButton('Ahora no',()=>action('decline',family.pending.request_id)));}
  else if(family.pending?.direction==='outgoing')actions.append(makeSocialButton('Cancelar propuesta de bebé',()=>action('cancel',family.pending.request_id)));
  else if(!family.both_adult)actions.append(document.createTextNode('Los dos Dinos tienen que ser adultos.'));
  else if(family.incubating)actions.append(document.createTextNode('Ya hay un huevo en vuestro nido.'));
  else if(family.affection>=family.next_threshold)actions.append(makeSocialButton('🪺 Proponer tener un huevo',()=>action('request',crypto.randomUUID())));
  box.append(actions);
 }catch(e){box.textContent=e.message;}
}
async function loadFriends(){
 const box=$('#friendsList');if(!box||!capuOnlineAccount())return;
 renderPlazaGames();
 try{
  const [discoveryResult,linksResult]=await Promise.allSettled([socialApi('/api/friends'),socialApi('/api/social/bonds')]);
  const discovery=discoveryResult.status==='fulfilled'?discoveryResult.value:{};
  const links=linksResult.status==='fulfilled'?linksResult.value:null;
 if(links)friendState=new Map((links.bonds||[]).map(b=>[b.target,b]));
  const online=publicLivePlotPeers();
  const pool=new Map(online.map(p=>[p.id,p]));
  for(const b of friendState.values())pool.set(b.target,{...b,...pool.get(b.target),id:b.target});
  for(const f of (discovery.friends||[]))if(!pool.has(f.id))pool.set(f.id,f);
  box.replaceChildren();
  if(!pool.size)box.textContent=discoveryResult.status==='rejected'?'No se pudo cargar el directorio. Puedes visitar desde Mascotas en directo.':'Aún no hay mascotas en tu lista.';
  for(const f of pool.values()){
   const state=friendState.get(f.id)||{friend:'none',love:'none'};
   const card=document.createElement('article');card.className='friend-card dino-friend-card';
   const title=document.createElement('b');title.textContent=socialPetLabel(f)+(online.some(p=>p.id===f.id)?' · En directo':'')+(state.love==='couple'?' · 💞 Pareja':state.friend==='friends'?' · 🤝 Amigos':'');
   const row=document.createElement('div');row.className='dino-social-buttons';
   const bond=async kind=>{await socialApi('/api/social/bonds',{target:f.id,kind});await loadFriends();};
   if(state.friend==='none')row.append(makeSocialButton('Solicitar amistad',()=>bond('friend_request')));
   if(state.friend==='incoming')row.append(makeSocialButton('Aceptar amistad',()=>bond('friend_accept')),makeSocialButton('Rechazar',()=>bond('friend_remove')));
   if(state.friend==='outgoing')row.append(makeSocialButton('Cancelar solicitud',()=>bond('friend_remove')));
   row.append(makeSocialButton('🏡 Visitar Tierra',()=>goToPublicExterior(f,visitSearchStatus)));
   row.append(makeSocialButton('👋 Saludar',async()=>{const out=await socialApi('/api/visit',{target:f.id,action:'hello'});toast(out.message||'👋 Saludo enviado.');}));
   if(state.friend==='friends'){
    const more=document.createElement('details'),caption=document.createElement('summary');caption.textContent='Cuidar, regalar y relación';
    const actions=document.createElement('div');actions.className='dino-social-buttons';
    actions.append(makeSocialButton('💚 Abrazo',async()=>{const d=await socialApi('/api/visit',{target:f.id,action:'hug'});toast(d.message||'💚 Abrazo enviado.');}));
    for(const [k,l] of Object.entries({food:'🍎 Dar comida',water:'💧 Dar agua',wash:'🫧 Bañar',clean:'🧹 Limpiar casa',comfort:'💚 Acariciar'}))actions.append(makeSocialButton(l,async()=>{const d=await socialApi('/api/social/care-friend',{target:f.id,kind:k,request:crypto.randomUUID()});toast(d.message);}));
    if(state.love==='none')actions.append(makeSocialButton('💞 Proponer pareja',()=>bond('love_request')));
    if(state.love==='incoming')actions.append(makeSocialButton('💞 Aceptar pareja',()=>bond('love_accept')),makeSocialButton('Ahora no',()=>bond('love_remove')));
    if(['outgoing','couple'].includes(state.love))actions.append(makeSocialButton(state.love==='couple'?'Terminar relación':'Cancelar propuesta',()=>bond('love_remove')));
    actions.append(makeSocialButton('Quitar amistad',()=>bond('friend_remove')));
    more.append(caption,actions);if(state.love==='couple'){const family=document.createElement('div');family.className='dino-family';more.append(family);more.addEventListener('toggle',()=>{if(more.open)renderDinoFamily(family,f);});}card.append(title,row,more);
   }else card.append(title,row);
   box.append(card);
  }
  loadWallet();loadCareRequests();
 }catch(e){if(!box.children.length)box.textContent=e.message;}
}
async function syncFriendEffects(){
 if(!onlineRegistered||hiddenAt||friendEffectsRunning||!sceneRef)return;
 friendEffectsRunning=true;
 try{
  const d=await socialApi('/api/social/effects');
  const seen=new Set(seenSocialEffects);let descriptions=[];
  for(const item of d.effects||[]){
   if(!Number.isInteger(item.id)||seen.has(item.id)||!String(item.action).startsWith('social_'))continue;
   seen.add(item.id);const kind=item.action.slice(7),actor=item.name||'Un amigo';
   if(kind==='food'){meters.hunger=Math.min(100,meters.hunger+20);descriptions.push('🍎 '+actor+' te ha dado de comer.');}
   if(kind==='water'){meters.thirst=Math.min(100,meters.thirst+25);descriptions.push('💧 '+actor+' te ha dado agua.');}
   if(kind==='wash'){meters.clean=Math.min(100,meters.clean+30);descriptions.push('🫧 '+actor+' te ha bañado.');}
   if(kind==='clean'){poopCount=0;firstLitterAt=0;updateHomeCareUI();descriptions.push('🧹 '+actor+' ha limpiado tu casa.');}
   if(kind==='play'){meters.happiness=Math.min(100,meters.happiness+14);descriptions.push('🎾 '+actor+' ha jugado con tu mascota.');}
   if(kind==='comfort'){meters.happiness=Math.min(100,meters.happiness+12);descriptions.push('💚 '+actor+' te ha cuidado.');}
   if(kind==='mess'){if(!poopCount)firstLitterAt=Date.now();poopCount=Math.min(5,poopCount+1);updateHomeCareUI();descriptions.push('💩 '+actor+' ha dejado una caca en tu parcela.');}
   if(kind==='scare')descriptions.push('😛 '+actor+' te ha gastado una broma.');
  }
  if(descriptions.length){seenSocialEffects=[...seen].slice(-150);updateHud();refreshMood();saveProgress();toast(descriptions.at(-1));}
 }catch(_){}
 finally{friendEffectsRunning=false;}
}
async function visitFriend(friend,button,action='hello'){if(button.disabled)return;button.disabled=true;try{const r=await fetch('/api/visit',{method:'POST',headers:apiHeaders(),body:JSON.stringify({target:friend.id,action})});const d=await r.json();if(!r.ok)throw Error(d.error||'No se pudo visitar a esta mascota.');toast('💚 '+(d.message||'¡Saludo enviado!'));button.textContent='✓ Saludo enviado';}catch(e){toast(e.message);button.disabled=false;}}
let socialSettings={allow_visits:true,visit_scope:'all',allow_pranks:true,allow_invites:true,allow_match:true};
const privacyControls=['visitScope','allowPranks','allowInvites','allowMatch','plotNotices'];
let privacyRead=null,privacyReady=false,privacyWriting=false;
function setPrivacyEditable(editable){privacyControls.forEach(id=>{const el=$('#'+id);if(el)el.disabled=!editable;});}
function displaySocialSettings(value){
 socialSettings=value;
 $('#visitScope').value=value.visit_scope||(value.allow_visits===false?'none':'all');
 $('#allowPranks').checked=value.allow_pranks!==false;$('#plotNotices').checked=value.plot_notices===true;
 $('#allowInvites').checked=value.allow_invites!==false;$('#allowMatch').checked=value.allow_match!==false;
}
function loadSocialSettings(){
 const feedback=$('#privacyFeedback');if(!feedback||privacyWriting)return;
 if(!capuOnlineAccount()){privacyReady=false;setPrivacyEditable(false);feedback.textContent='Conecta tu cuenta de CapuRex para cambiar los ajustes online.';return;}
 if(privacyRead)return privacyRead;
 privacyReady=false;setPrivacyEditable(false);feedback.textContent='Cargando ajustes…';
 const retry=$('#retryPrivacy');if(retry)retry.hidden=true;
 privacyRead=socialApi('/api/social/settings').then(value=>{
  if(!['all','friends','none'].includes(value.visit_scope)||typeof value.allow_pranks!=='boolean')throw Error('Ajustes no válidos');
  displaySocialSettings(value);privacyReady=true;feedback.textContent='Tus preferencias están guardadas.';
 }).catch(()=>{feedback.textContent='No se pudieron cargar tus ajustes. No se harán cambios.';if(retry)retry.hidden=false;})
 .finally(()=>{privacyRead=null;setPrivacyEditable(privacyReady&&!privacyWriting);});
 return privacyRead;
}
async function saveSocialSettings(event){
 if(!privacyReady||privacyRead||privacyWriting)return;
 const el=event.target,id=el.id,feedback=$('#privacyFeedback');
 const fields={allowPranks:'allow_pranks',allowInvites:'allow_invites',allowMatch:'allow_match',plotNotices:'plot_notices'};
 const next=id==='visitScope'?{visit_scope:el.value}:{[fields[id]]:el.checked};
 if(id!=='visitScope'&&!fields[id])return;
 privacyWriting=true;setPrivacyEditable(false);feedback.textContent='Guardando…';
 let succeeded=false;
 try{
  const result=await socialApi('/api/social/settings',next);
  const merged={...socialSettings,...next,...result};
  if(id==='visitScope'&&typeof result.allow_visits!=='boolean')merged.allow_visits=merged.visit_scope!=='none';
  displaySocialSettings(merged);feedback.textContent='✓ Guardado.';succeeded=true;
 }catch(_){feedback.textContent='No se pudo confirmar el cambio. Vuelve a cargar los ajustes.';privacyReady=false;$('#retryPrivacy').hidden=false;}
 finally{privacyWriting=false;setPrivacyEditable(succeeded&&privacyReady);}
}
const CAPUREX_ACCESS='https://capurex.lalibertadmovil.workers.dev';
const dinoInviteText='¡Ven a jugar conmigo a CapuRex! Abre el bot y crea tu dinosaurio 🦕';
let dinoInviteLink='';
function dinoInvitePayload(url){
 const t=encodeURIComponent(dinoInviteText),shareText=encodeURIComponent(dinoInviteText+'\n'+url);
 return {url,text:dinoInviteText,telegram:'https://t.me/share/url?url='+encodeURIComponent(url)+'&text='+t,
  whatsapp:'https://wa.me/?text='+shareText,mail:'mailto:?subject=CapuRex&body='+shareText};
}
function syncDinoInviteUI(){
 const value=$('#inviteLink'),note=$('#inviteStatus');
 if(value)value.value=dinoInviteLink;
 const ready=!!dinoInviteLink;
 for(const id of ['shareInvite','shareInviteOther','copyInvite']){const btn=$('#'+id);if(btn)btn.disabled=!ready;}
 const retry=$('#inviteRetry');if(retry)retry.hidden=ready;
 const others=$('#inviteFallback');
 if(ready&&others){
  const u=dinoInvitePayload(dinoInviteLink);$('#inviteWhatsApp').href=u.whatsapp;$('#inviteMail').href=u.mail;
 }
 if(note&&ready)note.textContent='Elige cómo compartir el enlace.';
}
let dinoShortcutApp=null,dinoShortcutState='outside',dinoShortcutEpoch=0,dinoShortcutTimer=null;
const DINO_SHORTCUT_TIMEOUT=4800;
function canAddDinoHomeShortcut(tg){
 return !!tg?.initData&&typeof tg.addToHomeScreen==='function'&&
  (typeof tg.isVersionAtLeast!=='function'||tg.isVersionAtLeast('8.0'));
}
function displayDinoHomeShortcut(state){
 dinoShortcutState=state;
 if(state!=='prompt'){clearTimeout(dinoShortcutTimer);dinoShortcutTimer=null;}
 const added=state==='added',enabled=['ready','unconfirmed'].includes(state),welcome=$('#welcomeShortcut');
 if(welcome)welcome.hidden=false;
 for(const id of ['#welcomeShortcutGuide','#dinoShortcutGuide']){
  const guide=$(id);if(guide)guide.hidden=added;
 }
 const line=({
  outside:'Para instalar el icono desde Chrome o Safari, abre la alternativa. El juego online seguirá en Telegram.',
  unsupported:'Telegram no pudo añadir el icono en este dispositivo. Puedes añadir un acceso desde Chrome o Safari.',
  unconfirmed:'Telegram no confirmó la instalación. Si no ves el icono, usa la alternativa de Chrome o Safari.',
  ready:'El icono abrirá el juego dentro de Telegram.',
  prompt:'Confirma la instalación si el móvil te lo pide.',
  added:'Ya puedes abrir CapuRex desde tu pantalla de inicio.'
 })[state]??'';
 for(const [buttonId,noteId] of [['#dinoHomeShortcut','#dinoHomeShortcutStatus'],['#welcomeHomeShortcut','#welcomeHomeShortcutStatus']]){
  const button=$(buttonId),note=$(noteId);
  if(button){
   button.hidden=state==='outside'||state==='unsupported';
   button.disabled=!enabled;button.textContent=added?'✓ Acceso directo añadido':'Añadir a pantalla de inicio';
  }
  if(note&&note.textContent!==line)note.textContent=line;
 }
}
function syncDinoHomeShortcut(){
 const tg=window.Telegram?.WebApp;
 if(!tg?.initData){displayDinoHomeShortcut('outside');return;}
 if(!canAddDinoHomeShortcut(tg)){displayDinoHomeShortcut('unsupported');return;}
 if(tg!==dinoShortcutApp){
  dinoShortcutApp=tg;displayDinoHomeShortcut('ready');
  tg.onEvent?.('homeScreenAdded',()=>{if(dinoShortcutApp===tg){dinoShortcutEpoch++;displayDinoHomeShortcut('added');}});
  const failed=()=>{
   if(dinoShortcutApp===tg&&dinoShortcutState!=='added'){dinoShortcutEpoch++;displayDinoHomeShortcut('unsupported');}
  };
  tg.onEvent?.('homeScreenFailed',failed);
  // Telegram's Android client can emit this event even when its SDK omits the public alias.
  window.Telegram?.WebView?.onEvent?.('home_screen_failed',failed);
 }
 if(typeof tg.checkHomeScreenStatus!=='function')return;
 const epoch=++dinoShortcutEpoch;
 try{tg.checkHomeScreenStatus(status=>{
  if(dinoShortcutApp!==tg||epoch!==dinoShortcutEpoch)return;
  if(status==='added')displayDinoHomeShortcut('added');
  else if(status==='unsupported')displayDinoHomeShortcut('unsupported');
  else if(!['prompt','unconfirmed','unsupported'].includes(dinoShortcutState))displayDinoHomeShortcut('ready');
  else if(status==='missed'&&dinoShortcutState==='unsupported')displayDinoHomeShortcut('unconfirmed');
 });}catch(_){if(dinoShortcutState!=='added')displayDinoHomeShortcut('ready');}
}
function addDinoHomeShortcut(){
 const tg=window.Telegram?.WebApp;
 if(!canAddDinoHomeShortcut(tg)||!['ready','unconfirmed'].includes(dinoShortcutState))return;
 dinoShortcutEpoch++;
 displayDinoHomeShortcut('prompt');
 try{tg.addToHomeScreen();}catch(_){displayDinoHomeShortcut('unsupported');return;}
 if(dinoShortcutState==='prompt')dinoShortcutTimer=setTimeout(()=>{
  if(dinoShortcutState==='prompt'){displayDinoHomeShortcut('unconfirmed');syncDinoHomeShortcut();}
 },DINO_SHORTCUT_TIMEOUT);
}
function openDinoShortcutGuide(event){
 const tg=window.Telegram?.WebApp;
 if(!tg?.initData||typeof tg.openLink!=='function')return;
 try{tg.openLink(CAPUREX_ACCESS+'/acceso');event.preventDefault();}catch(_){}
}
function prepareDinoInvite(){
 syncDinoHomeShortcut();
 dinoInviteLink=CAPUREX_ACCESS+'/invitar';
 syncDinoInviteUI();
 return Promise.resolve(dinoInviteLink);
}
function shareDinomundoTelegram(){
 if(!dinoInviteLink)return;
 const share=dinoInvitePayload(dinoInviteLink).telegram,tg=window.Telegram?.WebApp;
 if(tg?.openTelegramLink)tg.openTelegramLink(share);
 else window.open(share,'_blank','noopener');
}
async function shareDinomundoOther(){
 if(!dinoInviteLink)return;
 const fallback=$('#inviteFallback');
 if(typeof navigator.share==='function'){
  try{await navigator.share({title:'CapuRex',text:dinoInviteText,url:dinoInviteLink});return;}
  catch(e){if(e.name==='AbortError')return;}
 }
 if(fallback){fallback.hidden=false;$('#inviteWhatsApp')?.focus();}
}
async function copyDinoInvite(){
 if(!dinoInviteLink)return;
 const input=$('#inviteLink');
 try{if(!navigator.clipboard?.writeText)throw Error('Clipboard unavailable');await navigator.clipboard.writeText(dinoInviteLink);toast('🔗 Enlace copiado.');}
 catch(_){input?.focus();input?.select();input?.setSelectionRange(0,dinoInviteLink.length);toast('Seleccioné el enlace para que puedas copiarlo.');}
}


// Compatibility renderer only: there is no separate plot editor or style selector.
const landDesign=Object.freeze({home:'🏡',decor:'🌳',water:'💧'});

function chatPetAvatar(value){
 const normalized=String(value??'').trim().toLowerCase();
 return /^(male|macho)$/.test(normalized)?['♂','macho']:/^(female|hembra)$/.test(normalized)?['♀','hembra']:null;
}
let countryChatPending=null,countryChatRetry=null,countryChatEdit=0;
const countryChatDraftText=value=>value.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,180);
function countryChatStatus(message=''){
 const status=$('#countryChatStatus');if(status)status.textContent=message;
}
function currentCountryChatRetry(){
 return countryChatRetry?.country===publicWorldCountry&&Date.now()-countryChatRetry.at<300000?countryChatRetry:null;
}
function finishCountryChat(m){
 const pending=countryChatPending,input=$('#liveText');
 if(m?.entry)addChatMessage(m.entry);
 if(m?.entry&&m.entry.uid===liveSelf&&m.request===currentCountryChatRetry()?.id){
  if(countryChatEdit===countryChatRetry.edit&&countryChatDraftText(input.value)===countryChatRetry.text)input.value='';
  countryChatRetry=null;
  if(!pending||pending.id===m.request)countryChatStatus('Enviado');
 }
 if(!pending||m?.request!==pending.id)return;
 clearTimeout(pending.timer);countryChatPending=null;
 if(!m.entry)countryChatStatus(m.notice||'No se confirmó. Tu borrador sigue aquí.');
 syncCountryChatSend();
}
function syncCountryChatSend(){
 const send=$('#liveSend');if(!send)return;
 const ready=liveRoom===WORLD_LIVE_REQUEST&&liveRosterReady();
 send.disabled=!!countryChatPending||!ready;
 if(!countryChatPending&&!ready&&plazaOpen)countryChatStatus('Conectando al chat de tu mundo…');
}
function sendCountryChatText(){
 const text=countryChatDraftText($('#liveText').value);
 if(!text||countryChatPending)return;
 if(liveRoom!==WORLD_LIVE_REQUEST||!liveRosterReady()){syncCountryChatSend();return;}
 const old=currentCountryChatRetry();
 const retry=old?.text===text?{...old,edit:countryChatEdit}:{id:privateMessageId(),text,country:publicWorldCountry,at:Date.now(),edit:countryChatEdit};
 const {id}=retry;countryChatRetry=retry;
 const timer=setTimeout(()=>finishCountryChat({request:id,notice:'No se confirmó el envío. El borrador sigue aquí.'}),6500);
 countryChatPending={id,timer};countryChatStatus('Enviando…');syncCountryChatSend();
 if(!sendPlazaGame({type:'chat',request:id,text}))finishCountryChat({request:id,notice:'Se perdió la conexión. El borrador sigue aquí.'});
}

const countryChatLog=new Map();
const countryChatKey=m=>String(m.id||[m.at,m.uid,m.text].join(':'));
function mergeRecentCountryChat(messages){
 if(!Array.isArray(messages))return;
 const all=[...messages.slice(-25),...countryChatLog.values()].filter(m=>typeof m?.text==='string').sort((a,b)=>(a.at||0)-(b.at||0));
 const unique=new Map(all.map(m=>[countryChatKey(m),m]));countryChatLog.clear();$('#chatLog')?.replaceChildren();
 for(const m of [...unique.values()].slice(-40))addChatMessage(m);
}
function addChatMessage(m){
 const log=$('#chatLog');
 if(!log||typeof m?.text!=='string')return;
 const value=m.text.trim().slice(0,180);if(!value)return;
 const key=countryChatKey(m);if(countryChatLog.has(key))return;countryChatLog.set(key,m);while(countryChatLog.size>40)countryChatLog.delete(countryChatLog.keys().next().value);
 const uid=String(m.uid??''),existing=Object.hasOwn(livePeers,uid)?livePeers[uid]:null;
 const avatar=chatPetAvatar(m.sex)||chatPetAvatar(existing?.sex);
 const sender=Array.from(String(m.from||existing?.name||'Mascota').trim()||'Mascota').slice(0,20).join('');
 const keepEnd=log.scrollHeight-log.scrollTop-log.clientHeight<50;
 const line=document.createElement('div'),name=document.createElement('b'),body=document.createElement('span');
 line.className='chat-line';name.textContent=sender;
 if(avatar){const symbol=document.createElement('span');symbol.className='chat-sex';symbol.setAttribute('aria-label',avatar[1]);symbol.textContent=' '+avatar[0];name.append(symbol);}
 body.textContent=': '+value;
 line.append(name,body);log.append(line);log.classList.add('visible');
 while(log.children.length>40)log.firstElementChild.remove();
 if(keepEnd)log.scrollTop=log.scrollHeight;
}
const WORLD_LIVE_REQUEST='world:dinomundo';
const liveMapSeen=new Map();
function noteLiveMapPeer(uid,publicTrail,now=performance.now()){
 if(publicTrail===true)liveMapSeen.set(String(uid),now);
 else liveMapSeen.delete(String(uid));
}
let publicWorldCountry=null,hasPublicWorld=false,liveAttempt=0,liveConnectingRoom=null;
function countryWorldName(code,localize=true){
 if(!/^[A-Z]{2}$/.test(code??''))return 'Internacional';
 if(!localize)return code;
 try{return new Intl.DisplayNames(['es'],{type:'region',fallback:'none'}).of(code)||code;}catch(_){return code;}
}
function activePublicWorldName(){return hasPublicWorld?countryWorldName(publicWorldCountry):'Plaza online';}
function updatePublicWorldBadge(){
 const p=$('#plazaWorld');
 if(p)p.textContent=liveRoom===WORLD_LIVE_REQUEST?activePublicWorldName():'Parcela privada';
 updateShelterButton(player?.x);
}
let dinoGlobalSample=null,dinoGlobalRequest=null,dinoGlobalNext=0;
async function loadDinoOnlineCount(force=false){
 if(hiddenAt||!liveRosterReady()||!capuOnlineAccount())return;
 const now=Date.now();
 if(dinoGlobalRequest||!force&&now<dinoGlobalNext)return;
 dinoGlobalNext=now+4500+Math.random()*1100;
 const attempt=liveAttempt;
 dinoGlobalRequest=fetch('/api/online-count',{headers:apiHeaders(),cache:'no-store',signal:globalThis.AbortSignal?.timeout?.(4500)})
  .then(async r=>{
   if(!r.ok)throw Error('count unavailable');
   const d=await r.json();
   if(attempt!==liveAttempt||!liveRosterReady()||!Number.isSafeInteger(d?.count)||d.count<1)return;
   dinoGlobalSample={count:d.count,at:Date.now()};
  }).catch(()=>{}).finally(()=>{dinoGlobalRequest=null;onlineCount();});
 return dinoGlobalRequest;
}
let dinoLinkProblem='';
let requestedPublicEntry=false,publicPlazaTrip=null,publicPlazaRetry=null;
function makePublicPlazaRequestId(){
 if(typeof crypto.randomUUID==='function')return crypto.randomUUID();
 const b=crypto.getRandomValues(new Uint8Array(16));b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;
 const h=Array.from(b,v=>v.toString(16).padStart(2,'0')).join('');return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20);
}
function renderPublicWorldEntry(state=dinoOnlineConnectionState()){
 const button=$('#enterPublicWorld'),status=$('#publicWorldEntryStatus');if(!button||!status)return;
 const here=state==='online'&&liveRoom===WORLD_LIVE_REQUEST&&!liveMeetVisit&&!plotReturn;
 const count=Math.max(0,liveRoomCount()-1);
 const hint=publicPlazaTrip||publicPlazaRetry?'Viajando a la Plaza del Valle…':here?(count?activePublicWorldName()+' · '+count+(count===1?' mascota más en tu mundo.':' mascotas más en tu mundo.'):activePublicWorldName()+' · Todavía no hay otras mascotas. Puedes explorar mientras llegan.'):
  state==='telegram'?'Abre CapuRex desde el bot para entrar.':
  state==='session'?(capuSyncMode==='android'?'Cierra y vuelve a abrir la APK para renovar la sesión.':'Vuelve a abrir el juego desde el bot para renovar tu sesión.'):
  state==='network'?'No hay Internet. Vuelve a intentarlo cuando se conecte.':
  state==='replaced'?'Esta cuenta está abierta en otra sesión. Puedes entrar desde este móvil.':
  requestedPublicEntry&&state==='connecting'?'Conectando con tu mundo…':'Puedes explorar aunque no haya nadie más.';
 if(status.textContent!==hint)status.textContent=hint;
 const label=publicPlazaTrip||publicPlazaRetry||requestedPublicEntry&&state==='connecting'?'Entrando…':'Entrar al mundo online';if(button.textContent!==label)button.textContent=label;
 button.disabled=!!publicPlazaTrip||!!publicPlazaRetry||requestedPublicEntry&&state==='connecting';
}
function clearPublicPlazaTrip(){
 if(publicPlazaTrip)clearTimeout(publicPlazaTrip.timer);publicPlazaTrip=null;
}
function completePublicWorldEntry(retrying=false){
 if(!requestedPublicEntry||publicPlazaTrip||liveRoom!==WORLD_LIVE_REQUEST||liveMeetVisit||!liveRosterReady()||!player?.active)return;
 requestedPublicEntry=false;
 if(!homeInside&&!neighborhood&&!plotReturn&&Math.abs(player.x-SHARED_PLAZA_MID)<=220&&!retrying){
  stopToChangeRoom();setMapRoute(null);closeDinoDestinations(false);closeSocialHub();toast('🌍 Ya estás en el punto de encuentro · '+activePublicWorldName()+'.');return;
 }
 const id=makePublicPlazaRequestId(),session=liveSocket;
 if(!sendPlazaGame({type:'country_plaza_enter',id})){renderPublicWorldEntry();return;}
 publicPlazaTrip={id,session,timer:setTimeout(()=>{
  if(publicPlazaTrip?.id!==id)return;
  clearPublicPlazaTrip();
  if(liveSocket!==session){requestedPublicEntry=true;renderPublicWorldEntry();return;}
  if(retrying){renderPublicWorldEntry();toast('No se pudo conectar con la plaza. Vuelve a tocar Mundo.');return;}
  const retry={expires:Date.now()+14000};publicPlazaRetry=retry;
  renderPublicWorldEntry();
  setTimeout(()=>{if(publicPlazaRetry!==retry)return;publicPlazaRetry=null;renderPublicWorldEntry();toast('No se pudo conectar con la plaza. Vuelve a tocar Mundo.');},14000);
  connectLive(WORLD_LIVE_REQUEST,true);
 },6500)};
 renderPublicWorldEntry();
}
function handlePublicPlazaArrival(m){
 const trip=publicPlazaTrip;
 if(!trip||trip.session!==liveSocket||m.id!==trip.id)return;
 clearPublicPlazaTrip();renderPublicWorldEntry();
 if(m.error){toast(m.error);return;}
 finishPublicPlazaArrival(Number(m.x)*WORLD_W/100);
}
function finishPublicPlazaArrival(x){
 if(!onSharedPlaza(x)||!player?.active)return;
 if(isSleeping)wakeUp();
 leaveNeighborhood();clearMeetNavigation();closeDinoDestinations(false);
 closeSocialHub();closePlazaChat();closePrivateChat();
 setPlotScenePlacement(x,OUTDOOR_SPAWN_Y,false);
 markDinoPlacement();notePetInteraction();lastNetX=-1;
 updateShelterButton(x);saveProgress();
 toast('🌍 Plaza del Valle · '+activePublicWorldName()+(liveRoomCount()===1?' · Puedes explorar mientras llegan otros.':' · ¡Ya estás en el punto de encuentro!'));
}
async function requestPublicWorldEntry(){
 if(publicPlazaTrip||publicPlazaRetry)return;
 const state=dinoOnlineConnectionState();
 if(state==='telegram'||state==='session'||state==='network'){renderPublicWorldEntry(state);return;}
 requestedPublicEntry=true;
 if(state==='replaced')liveReplaced=false;
 if(liveMeetVisit){returnFromLiveMeet(true);renderPublicWorldEntry();return;}
 if(liveRoom===WORLD_LIVE_REQUEST&&liveRosterReady()){completePublicWorldEntry();return;}
 if(!onlineRegistered&&!await ensureOnlineRegistration(true)){renderPublicWorldEntry();return;}
 if(!requestedPublicEntry)return;
 if(liveRosterReady()&&liveRoom===WORLD_LIVE_REQUEST){completePublicWorldEntry();return;}
 connectLive(WORLD_LIVE_REQUEST);
 renderPublicWorldEntry();
}
$('#enterPublicWorld')?.addEventListener('click',requestPublicWorldEntry);
const dinoLinkDescriptions={
 telegram:['Abre desde Telegram','Este juego se abrió sin una sesión de Telegram. Puedes jugar solo, pero para salir online entra desde el botón del bot.'],
 network:['Sin Internet','Este móvil no tiene conexión a Internet. Comprueba el wifi o los datos y vuelve a intentar.'],
 session:['Abre el bot otra vez','Telegram no ha validado esta sesión. Cierra el juego y vuelve a abrirlo desde el botón del bot, con la cuenta que quieres usar.'],
 replaced:['Cuenta abierta en otro sitio','CapuRex está abierto con esta misma cuenta en otro dispositivo o ventana. Usar este móvil cerrará aquella sesión.'],
 connecting:['Conectando…','Estamos conectando tu mascota. Puedes seguir jugando mientras tanto.'],
 retry:['Sin conexión con la plaza','El juego no logró entrar en la plaza. Puedes reintentar sin cerrar ni perder la partida.'],
 online:['Estás online','En Visitar puedes entrar a tu mundo o buscar otras mascotas.']
};
function dinoOnlineConnectionState(){
 if(!capuOnlineAccount())return capuSyncMode==='android'?'session':'telegram';
 if(navigator.onLine===false)return 'network';
 if(registrationNeedsReopen||dinoLinkProblem==='session')return 'session';
 if(liveReplaced)return 'replaced';
 if(liveRosterReady())return 'online';
 return liveConnectingRoom||registrationPending&&!dinoLinkProblem||liveSocket?.readyState<2?'connecting':'retry';
}
function renderDinoConnection(state){
 const box=$('#dinoConnectionPanel');if(!box||box.hidden)return;
 const [title,detail]=dinoLinkDescriptions[state];
 $('#dinoConnectionTitle').textContent=title;
 $('#dinoConnectionBody').textContent=state==='session'&&capuSyncMode==='android'?'Cierra y vuelve a abrir la APK para reconectar tu cuenta.':detail;
 $('#dinoConnectionBot').hidden=capuSyncMode==='android'||!['telegram','session'].includes(state);
 const retry=$('#dinoConnectionRetry');
 retry.hidden=['telegram','session','online'].includes(state);
 retry.disabled=state==='connecting';
 retry.textContent=state==='replaced'?'Usar este móvil':'Reintentar';
 $('#dinoConnectionPlayers').hidden=state!=='online';
}
function closeDinoConnection(){
 const panel=$('#dinoConnectionPanel');if(panel)panel.hidden=true;
 $('#dinoOnlineStatus')?.focus();syncTelegramBackButton();
}
$('#dinoOnlineStatus')?.addEventListener('click',()=>{
 $('#dinoConnectionPanel').hidden=false;renderDinoConnection(dinoOnlineConnectionState());
 $('#dinoConnectionClose')?.focus();syncTelegramBackButton();
});
$('#dinoConnectionClose')?.addEventListener('click',closeDinoConnection);
$('#dinoConnectionPlayers')?.addEventListener('click',()=>{closeDinoConnection();openOnlineShortcut('friends');});
$('#dinoConnectionRetry')?.addEventListener('click',()=>{
 if(['telegram','session','connecting','online'].includes(dinoOnlineConnectionState()))return;
 liveReplaced=false;dinoLinkProblem='';
 if(onlineRegistered)connectLive(liveRoom,true);else ensureOnlineRegistration(true);
 onlineCount();
});
window.addEventListener('offline',()=>onlineCount());
function onlineCount(){
 const el=$('#onlineCount'),pill=$('.online-pill'),ready=liveRosterReady();
 const state=dinoOnlineConnectionState();
 const total=ready&&dinoGlobalSample&&Date.now()-dinoGlobalSample.at<16000?dinoGlobalSample.count:null;
 const roomName=liveRoom===WORLD_LIVE_REQUEST?activePublicWorldName():'Tierra privada';
 const label=total!==null?total+' online':ready?'— online':({telegram:'Modo solo',network:'Sin Internet',session:'Reabre el bot',replaced:'Otra sesión',connecting:'Conectando…'})[state]||'Sin conexión';
 if(el&&el.textContent!==label)el.textContent=label;
 renderDinoConnection(state);renderPublicWorldEntry(state);
 if(pill){
  pill.classList.toggle('connected',ready);
  const label=total!==null?total+' online en todo CapuRex; '+liveRoomCount()+' en '+roomName+', incluyéndote':
   ready?'Total online no disponible; '+liveRoomCount()+' en '+roomName+', incluyéndote':'';
  if(label){pill.setAttribute('aria-label',label);pill.title=label;}
  else{pill.setAttribute('aria-label','Conexión: '+dinoLinkDescriptions[state][0]);pill.removeAttribute('title');}
 }
}
setInterval(()=>{if(!hiddenAt&&liveRosterReady())loadDinoOnlineCount();if(!hiddenAt)renderValleyTogether();},1500);
const LIVE_HEARTBEAT_MS=6000,LIVE_HEARTBEAT_TIMEOUT_MS=20000;
function checkDinoLiveHeartbeat(now=Date.now()){
 if(hiddenAt||liveReplaced||!liveRosterReady())return;
 const socket=liveSocket;
 if(socket.capeHeartbeatSeen&&now-socket.capeHeartbeatSeen>LIVE_HEARTBEAT_TIMEOUT_MS){
  dinoLinkProblem='retry';
  // Android WebView can leave a broken network connection in OPEN state.
  // Don't wait indefinitely for its close event.
  void connectLive(liveRoom,true);
  return;
 }
 try{socket.send('{"type":"presence_ping","ack":true}');}catch(_){try{socket.close();}catch(_){}}
}
setInterval(checkDinoLiveHeartbeat,LIVE_HEARTBEAT_MS);
// A WebView can resume while the original ticket request is unwinding or the
// transport is closed with no callback. Recover the actual requested room,
// without taking over a replaced session or overriding a current invitation.
function recoverForegroundDinoOnline(){
 if(!gameStarted||hiddenAt||document.hidden||navigator.onLine===false||!capuOnlineAccount()||liveReplaced||registrationNeedsReopen||dinoLinkProblem==='session')return;
 if(!onlineRegistered){if(!registrationPending&&!registrationTimer)void ensureOnlineRegistration();return;}
 if(liveConnectingRoom||liveRetry||liveSocket?.readyState<2)return;
 void connectLive(liveRoom);
}
setInterval(recoverForegroundDinoOnline,7000);
window.addEventListener('focus',recoverForegroundDinoOnline);
window.addEventListener('pageshow',recoverForegroundDinoOnline);
const peerRexClips={
 idle:[0,3,4,-1],run:[6,11,12,-1],jump:[12,12,10,0],happy:[24,27,6,-1],sad:[28,31,4,-1],
 sleep:[32,35,3,-1],eat:[36,39,7,-1],drink:[40,43,5,-1],dance:[44,47,8,-1],blink:[18,21,12,0]
};
function dinoPeerLook(peer){
 const variant=peer.sex==='female'||peer.sex==='hembra'?'hembra':'macho';
 const stage=Object.hasOwn(rexAgeIds,peer.stage)?peer.stage:'Bebé';
 const skin=/^#[0-9a-f]{6}$/i.test(peer.color||'')?peer.color.toLowerCase():'#70b8a0';
 const scale=({'Bebé':.96,'Joven':1.08,'Adulto':1.21,'Anciano':1.23})[stage];
 return {variant,stage,skin,scale,key:'peer-rex-'+rexAgeIds[stage]+'-'+variant+'-'+skin.slice(1)};
}
function removePeerAtlas(scene,key){
 for(const suffix of Object.keys(peerRexClips)){const clip=key+'-'+suffix;if(scene.anims.exists(clip))scene.anims.remove(clip);}
 for(const pose of ['glide','push','brake']){
  const clip=key+'-scoot-'+pose;if(scene.anims.exists(clip))scene.anims.remove(clip);
 }
 if(scene.textures.exists(key+'-ride'))scene.textures.remove(key+'-ride');
 if(scene.textures.exists(key))scene.textures.remove(key);
 scene.peerRexAtlases?.delete(key);
}
function getPeerRexAtlas(scene,look,art){
 if(scene.textures.exists(look.key))return look.key;
 const bound=scene.peerRexAtlases??=new Set();
 if(bound.size>=6)return '';
 const w=160,h=144,cols=6,rows=8,tex=scene.textures.createCanvas(look.key,cols*w,rows*h);
 try{
  const c=tex.getContext();c.drawImage(art,0,0,cols*w,rows*h,0,0,cols*w,rows*h);
  recolorRex(c,cols*w,rows*h,look.skin,look.stage==='Anciano',{age:rexAgeIds[look.stage],variant:look.variant});
  for(let i=0;i<cols*rows;i++)tex.add(i,0,i%cols*w,Math.floor(i/cols)*h,w,h);
  tex.refresh();
  for(const [suffix,[start,end,frameRate,repeat]] of Object.entries(peerRexClips)){
   scene.anims.create({key:look.key+'-'+suffix,frames:scene.anims.generateFrameNumbers(look.key,{start,end}),frameRate,repeat});
  }
  const source=tex.getSourceImage(),rideTex=scene.textures.createCanvas(look.key+'-ride',w*6,h);
  if(rideTex){
   const rc=rideTex.getContext();
   ['glide','push','brake'].forEach((pose,i)=>{
    const start=i*2;
    DINO_BODY_FRAMES['scoot-'+pose].forEach((frame,j)=>{
     paintDinoBodyFrame(rc,source,start+j,frame,w,h);
     rideTex.add(start+j,0,(start+j)*w,0,w,h);
    });
    scene.anims.create({key:look.key+'-scoot-'+pose,frames:scene.anims.generateFrameNumbers(rideTex.key,{start,end:start+1}),frameRate:DINO_BODY_TEMPOS['scoot-'+pose],repeat:-1});
   });
   rideTex.refresh();
  }
  bound.add(look.key);return look.key;
 }catch(_){removePeerAtlas(scene,look.key);return '';}
}
function warmPeerRex(scene,p){
 if(!p||p.artPending||p.key!=='dino'||scene.peerRexAtlases?.size>=6&&!scene.textures.exists(p.look.key))return;
 p.artPending=true;requestRexArt(p.look.stage,p.look.variant).then(art=>{
  if(!art||sceneRef!==scene||peerSprites[p.uid]!==p||!p.sprite.active)return;
  const key=getPeerRexAtlas(scene,p.look,art);if(!key)return;
  p.key=key;p.sprite.anims.stop();p.sprite.setTexture(key,0).clearTint();
 }).finally(()=>{p.artPending=false;});
}
function livePeerSceneX(peer){
 const raw=Number.isFinite(peer?.road)?peer.road:(Number(peer?.x)||0)/100*WORLD_W;
 if(liveRoom!==WORLD_LIVE_REQUEST||!hasPublicWorld)return raw;
 const own=ownRoadLandSlot(),remote=remoteOwnLand(peer),view=sceneRef?.parcelView;
 if(view){
  if(!Number.isFinite(peer?.road))return peer?.friendId===view.land.key?raw:NaN;
  if(!remote)return NaN;
  const target=roadLandSlotAt(raw,remote.slot);
  if(target!==view.land.slot)return NaN;
  const center=roadX(roadLandSide(target,remote.slot),roadCrossingSlot(target,remote.slot));
  return roadLandLocalX(.5+(raw-center)/ROAD_LAND_SPAN);
 }
 if(Number.isFinite(peer?.road)&&Number.isSafeInteger(own)&&remote){
  const sender=remote.slot,target=roadLandSlotAt(raw,sender);
  const oldCenter=roadX(roadLandSide(target,sender),roadCrossingSlot(target,sender)),fraction=.5+(raw-oldCenter)/ROAD_LAND_SPAN;
  if(target===own)return roadLandLocalX(fraction);
  const goal=roadLandDirectorySlot(target);
  if(goal)return goal.x+(fraction-.5)*ROAD_LAND_SPAN;
 }
 if(!Number.isFinite(peer?.road)&&roadLandOwnedCore(raw)){
  const land=remoteOwnLand(peer);
  if(land)return roadLandRemoteX(land.x,raw);
 }
 return raw;
}
function livePeerVisible(peer,uid,now){
 if(!peer||peer.inShelter===true||sceneRef?.parcelView&&!Number.isFinite(livePeerSceneX(peer)))return false;
 const seen=liveMapSeen.get(uid);
 if(Number.isFinite(peer.road))return Number.isFinite(seen)&&now-seen<=12000;
 if(liveRoom===WORLD_LIVE_REQUEST&&hasPublicWorld&&roadLandOwnedCore(Number(peer.x)/100*WORLD_W)&&!remoteOwnLand(peer))return false;
 return liveRoom!==WORLD_LIVE_REQUEST||!hasPublicWorld||publicPeerOnTrail(peer,seen,now);
}
function syncRemoteDinoRide(scene,p,sku){
 if(p.rideArt&&p.rideArt.sku!==sku){p.rideArt.deck.destroy();p.rideArt=null;}
 if(!sku)return;
 const sprite=p.sprite,r=p.rideArt??=buildDinoRide(scene,sku,sprite,sprite.depth+.1);
 const scale=Math.min(1.02,p.look.scale),face=sprite.flipX?-1:1,meta=DINO_RIDES[sku];
 r.spin=(r.spin+(sprite.x-r.previousX)*face*57.2958/(meta.radius*scale))%360;
 r.previousX=sprite.x;
 r.deck.setVisible(true).setPosition(sprite.x,sprite.y+dinoForegroundY(sprite)+60*p.look.scale-(meta.radius+(sku==='scooter'?5:3))*scale).setScale(face*scale,scale);
 for(const wheel of r.wheels)wheel.setAngle(r.spin);
}
function addRemotePeer(peer){
 if(!sceneRef||!peer?.uid)return;
 const uid=String(peer.uid),targetX=livePeerSceneX(peer)||0,targetY=Number.isFinite(Number(peer.y))?Number(peer.y):GROUND_Y-42;
 livePeers[uid]=peer;noteLiveMapPeer(uid,peer.canWhisper||Number.isFinite(peer.road));
 if(peerSprites[uid]){Object.assign(peerSprites[uid],{targetX,targetY});return;}
 const look=dinoPeerLook(peer),sprite=sceneRef.add.sprite(targetX,targetY,'dino',0).setScale(look.scale).setDepth(4).setFlipX(!!peer.facing).setTint(hexColor(look.skin));
 const symbol=peer.sex==='female'||peer.sex==='hembra'?'♀':peer.sex==='male'||peer.sex==='macho'?'♂':'';
 const badge=symbol?sceneRef.add.text(targetX,targetY-68,symbol,{fontFamily:'system-ui,sans-serif',fontSize:'14px',fontStyle:'bold',color:'#f9fff3',stroke:'#21443b',strokeThickness:3}).setOrigin(.5).setDepth(5.1):null;
 const p={uid,sprite,badge,targetX,targetY,look,facing:!!peer.facing,state:String(peer.state||'idle'),crouching:!!peer.crouching,bubble:null,key:'dino'};
 peerSprites[uid]=p;
 const show=!homeInside&&livePeerVisible(peer,uid,performance.now());
 sprite.setVisible(show);badge?.setVisible(show);sprite.anims.play('dino-idle');if(show)warmPeerRex(sceneRef,p);else sprite.anims.pause();
 onlineCount();
}
function removeRemotePeer(uid){
 uid=String(uid);const p=peerSprites[uid];
 if(p){p.rideArt?.deck.destroy();p.sprite.destroy();p.badge?.destroy();p.bubble?.destroy();delete peerSprites[uid];
  if(sceneRef&&p.key!=='dino'&&!Object.values(peerSprites).some(v=>v.key===p.key))removePeerAtlas(sceneRef,p.key);
 }
 delete livePeers[uid];liveMapSeen.delete(uid);onlineCount();
}
/* Rex Rally: identical course and driving rules on client and server. */
const rexRallyCourse=(()=>{
 const knots=[[148,300],[111,213],[147,114],[253,66],[379,107],[510,84],[599,154],[593,254],[504,320],[412,276],[293,319],[216,338]];
 const points=[];let total=0;
 for(let i=0;i<knots.length;i++){
  const n=knots.length,p=knots[(i+n-1)%n],a=knots[i],b=knots[(i+1)%n],q=knots[(i+2)%n];
  for(let j=0;j<20;j++){
   const t=j/20,tt=t*t,ttt=tt*t;
   const xy=a.map((v,k)=>(2*v+(-p[k]+b[k])*t+(2*p[k]-5*v+4*b[k]-q[k])*tt+(-p[k]+3*v-3*b[k]+q[k])*ttt)/2);
   if(points.length){const prev=points.at(-1);total+=Math.hypot(xy[0]-prev.x,xy[1]-prev.y);}
   points.push({x:xy[0],y:xy[1],s:total});
  }
 }
 total+=Math.hypot(points[0].x-points.at(-1).x,points[0].y-points.at(-1).y);
 return {points,total,puddles:[[.22,-14],[.53,14]],ramps:[[.38,14],[.80,-14]]};
})();
function rexRallyClamp(n,a,b){return Math.max(a,Math.min(b,n));}
function rexRallyPoint(s){
 const {total,points}=rexRallyCourse;const d=(s%total+total)%total;
 let low=0,hi=points.length;
 while(hi-low>1){const m=(low+hi)>>1;if(points[m].s<=d)low=m;else hi=m;}
 const a=points[low],b=points[hi%points.length],t=(d-a.s)/((hi===points.length?total:b.s)-a.s);
 const dx=b.x-a.x,dy=b.y-a.y,len=Math.hypot(dx,dy)||1;
 return {x:a.x+dx*t,y:a.y+dy*t,dx:dx/len,dy:dy/len};
}
function rexRallyStart(slot=0){
 return {s:0,lane:[-19,-6,6,19][slot%4],speed:0,turn:0,boost:0,mark:-1,finish:0};
}
function rexRallyStep(p,dt,elapsed){
 if(p.finish)return;
 const total=rexRallyCourse.total,a=rexRallyPoint(p.s+5),b=rexRallyPoint(p.s+28);
 const curve=rexRallyClamp((a.dx*b.dy-a.dy*b.dx)*290,-45,45);
 p.lane=rexRallyClamp(p.lane+(p.turn*94-curve*(p.speed/117))*dt,-37,37);
 const frac=(p.s%total)/total,lap=Math.floor(p.s/total);
 for(const [i,[at,lane]] of rexRallyCourse.ramps.entries()){
  const mark=lap*2+i;
  if(frac>=at&&frac<at+.019&&Math.abs(p.lane-lane)<13&&p.mark!==mark){p.mark=mark;p.boost=.77;}
 }
 const wet=rexRallyCourse.puddles.some(([at,lane])=>frac>=at&&frac<at+.029&&Math.abs(p.lane-lane)<13);
 const target=p.boost>0?157:wet?65:Math.abs(p.lane)>31?78:117;
 p.speed+=(target-p.speed)*Math.min(1,dt*4.3);
 p.boost=Math.max(0,p.boost-dt);p.s+=p.speed*dt;
 if(p.s>=total*2){p.s=total*2;p.finish=elapsed;}
}

const rexRallyUi=(()=>{
 let panel,canvas,paint,retro,controls,info,list,practice,join,close,frame,clock,mode='',race,at=0,last=0,steps=0,turn=0,opening,keys=new Set(),pointers=new Map(),sample=0;
 const colors=['#8de46d','#66dffc','#ffc16d','#dfa1ff'];
 const send=(type,extra={})=>{
  if(liveRoom!==WORLD_LIVE_REQUEST||!liveRosterReady())return false;
  try{liveSocket.send(JSON.stringify({type,...extra}));return true;}catch(_){return false;}
 };
 function clear(){keys.clear();pointers.clear();steer();}
 function steer(){
  const direction=[...keys,...pointers.values()];turn=(direction.includes(1)?1:0)-(direction.includes(-1)?1:0);
  controls?.querySelectorAll('button').forEach((b,i)=>b.classList.toggle('steering',turn===(i?1:-1)));
 }
 function leave(){if(mode==='online')send('rex_rally_leave');mode='';race=null;at=0;clear();controls.hidden=true;at=0;}
 function dismiss(){if(!panel?.open)return;leave();cancelAnimationFrame(frame);panel.close();opening?.focus({preventScroll:true});syncTelegramBackButton();}
 function start(which){
  leave();resetChase();list.replaceChildren();sample=0;last=performance.now();
  if(which==='practice'){
   mode='practice';clock=last+3000;steps=0;
   race={players:[{uid:'me',name:petName,...rexRallyStart(1)},...['Brasa','Ceniza','Chispa'].map((name,i)=>({uid:'rally-npc-'+i,name,...rexRallyStart([0,2,3][i]),s:[21,13,28][i],npc:i+1}))]};
   info.textContent='Tres rivales de práctica · Aceleración automática';
  }else if(send('rex_rally_join')){
   mode='online';sample=last;info.textContent='Buscando corredores en tu mundo…';
  }else info.textContent='Para competir, abre CapuRex desde Telegram y conéctate al mundo online. Puedes practicar aquí mismo.';
  buttons();
 }
 function buttons(){join.hidden=practice.hidden=!!mode;controls.hidden=!(mode==='practice'||mode==='online'&&race?.start&&!race.done);}
 function rank(players){return [...players].sort((a,b)=>a.finish&&b.finish?a.finish-b.finish:a.finish?-1:b.finish?1:b.s-a.s);}
 function timeText(ms){return (ms/1000).toFixed(1).replace('.',',')+' s';}
 function finish(state){
  const wasPracticing=mode==='practice';mode='';clear();buttons();
  info.textContent=state.short?'Carrera cancelada: no quedan dos corredores.':wasPracticing?'¡Entrenamiento completado!':state.players.every(p=>p.finish)?'¡Carrera terminada!':'Tiempo agotado';
  list.replaceChildren(...rank(state.players).map((p,i)=>{
   const li=document.createElement('li');
   li.textContent=(state.short?'':(i+1)+'. ')+p.name+' · '+(p.finish?timeText(p.finish):'Sin terminar');return li;
  }));
 }
 function receive(m){
  if(!panel?.open||mode!=='online')return;
  if(m.type==='rex_rally_closed'){leave();buttons();info.textContent=m.notice||'La sala se cerró.';return;}
  if(m.type!=='rex_rally_state'||!Array.isArray(m.players))return;
  if(race?.players)for(const p of m.players){
   const old=race.players.find(x=>x.uid===p.uid);
   if(old){p.showS=old.showS??old.s;p.showLane=old.showLane??old.lane;}
  }
  race=m;sample=performance.now();if(m.done)finish(m);else buttons();
 }
 // Chase view: 3D road projection with one cached sky and small, reusable sprites.
 const hill=s=>4.8*Math.sin(s/rexRallyCourse.total*Math.PI*4)+3.6*Math.sin(s/rexRallyCourse.total*Math.PI*8+.8);
 const curved=s=>rexRallyPoint(s+8);
 const rearWidth=720,rearHeight=460,maxView=550;
 function poly(c,color,...xy){
  c.fillStyle=color;c.beginPath();c.moveTo(xy[0],xy[1]);
  for(let i=2;i<xy.length;i+=2)c.lineTo(xy[i],xy[i+1]);
  c.closePath();c.fill();
 }
 function ellipse(c,color,x,y,rx,ry){c.fillStyle=color;c.beginPath();c.ellipse(x,y,rx,ry,0,0,Math.PI*2);c.fill();}
 function sheet(w,h,draw){
  const c=document.createElement('canvas');c.width=w;c.height=h;draw(c.getContext('2d'));return c;
 }
 function skyArt(){return sheet(1080,244,c=>{
  const sky=c.createLinearGradient(0,0,0,236);sky.addColorStop(0,'#54899a');sky.addColorStop(.58,'#9cc6bc');sky.addColorStop(1,'#efd2a5');c.fillStyle=sky;c.fillRect(0,0,1080,244);
  ellipse(c,'#fce5a380',818,78,43,43);ellipse(c,'#fff2bf',818,78,24,24);
  for(const [x,y,a] of [[270,62,1],[506,96,.8],[100,91,.7],[975,91,.85],[654,48,.65]]){
   ellipse(c,'#e5e9d39c',x,y,60*a,7*a);ellipse(c,'#e5e9d3ba',x-11,y-3,34*a,10*a);
  }
  poly(c,'#698688',0,215,36,161,79,167,134,126,185,146,238,200,323,152,372,179,428,143,483,156,531,117,612,159,698,130,778,176,837,139,891,163,958,139,1016,184,1080,142,1080,244,0,244);
  // Humeante: smoky summit and a lava cut, drawn independently from the road.
  poly(c,'#485e62',472,220,532,167,575,91,606,88,630,104,653,156,729,220);
  poly(c,'#566267',535,218,588,103,607,94,629,106,642,159,686,220);
  poly(c,'#344e56',483,220,542,177,560,180,577,152,557,221);
  poly(c,'#e7a772',585,94,604,91,620,100,618,106,603,101,593,116,590,129,586,117,588,106);
  for(const [x,y,r] of [[606,84,12],[599,70,17],[617,53,22],[641,39,26]])ellipse(c,'#d7c5ad62',x,y,r*1.6,r*.67);
  poly(c,'#416c66',0,228,53,194,110,188,183,211,242,176,294,179,376,214,439,191,475,196,548,213,632,190,707,211,786,185,856,210,939,180,1021,191,1080,217,1080,244,0,244);
  poly(c,'#395e54',0,242,100,210,190,218,243,210,334,230,392,214,477,232,542,218,616,237,689,215,747,216,839,229,913,215,980,240,1080,221,1080,244,0,244);
 });}
 function fernArt(variant){return sheet(100,132,c=>{
  ellipse(c,'#153f3d37',50,125,43,6);
  if(variant===2){
   poly(c,'#424b48',10,122,25,90,44,77,74,89,93,120);
   poly(c,'#6d7565',18,114,29,90,42,82,73,93,50,105,47,122);
   poly(c,'#899482',29,92,43,79,69,87,54,94);
   return;
  }
  poly(c,'#624d38',45,121,47,57,51,35,55,60,55,113,67,124,39,124);
  poly(c,'#8f7650',45,122,48,63,51,37,52,115,48,125);
  if(variant===0){
   for(const [x,y,r] of [[51,26,21],[31,40,22],[67,42,23],[48,52,24],[80,55,14],[23,58,16]]){
    ellipse(c,'#275748',x,y,r,r*.75);ellipse(c,'#588169',x-2,y-5,r*.88,r*.54);ellipse(c,'#84a07982',x-5,y-8,r*.62,r*.29);
   }
  }else{
   for(let i=0;i<7;i++){
    const a=5+i*14,y=74+(i%2)*11;
    c.strokeStyle=i%2?'#407460':'#77a078';c.lineWidth=7;
    c.beginPath();c.moveTo(51,64);c.bezierCurveTo(45,34,a,31,a,y);c.stroke();
    poly(c,i%2?'#497f67':'#679a73',a,y,a-5,y-21,a+4,y-34,a+8,y-18);
   }
  }
 });}
 // Native low-poly chase view. One static mesh for the entire course, then one
 // small mesh per racer. The existing Canvas renderer is the automatic fallback.
 function rexRallyRetro(screen){
  const view=document.createElement('canvas');view.className='rally-retro-world';view.width=656;view.height=420;view.setAttribute('aria-hidden','true');
  const g=view.getContext('webgl',{alpha:true,antialias:false,depth:true,powerPreference:'low-power'});
  if(!g)return null;
  let lost=false;
  view.addEventListener('webglcontextlost',event=>{event.preventDefault();lost=true;view.hidden=true;});
  // Do not repeatedly rebuild a lost GPU context mid-race.
  const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]],
   sub=(a,b)=>a.map((v,i)=>v-b[i]),norm=a=>{const d=Math.hypot(...a)||1;return a.map(v=>v/d);},
   dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
  const rgb=h=>[parseInt(h.slice(1,3),16)/255,parseInt(h.slice(3,5),16)/255,parseInt(h.slice(5,7),16)/255];
  const total=rexRallyCourse.total,light=norm([-.39,.87,-.44]);
  const shaders=[
   `precision mediump float;attribute vec3 v;attribute vec3 c;attribute float m;
   uniform vec3 cam,side,up,forward,pos;
   uniform float yaw,roll;
   varying vec3 color;varying float fog;varying vec3 world;varying float mat;
   void main(){
    float cs=cos(roll),sn=sin(roll),cy=cos(yaw),sy=sin(yaw);
    vec3 n=vec3(v.x*cs-v.y*sn,v.x*sn+v.y*cs,v.z);
    world=vec3(n.x*cy+n.z*sy,n.y,n.z*cy-n.x*sy)+pos;
    vec3 r=world-cam;float z=dot(r,forward);
    gl_Position=vec4(dot(r,side)*1.24,dot(r,up)*1.94,z*1.0043-4.01,z);
    color=c;fog=smoothstep(130.0,720.0,z);mat=m;
   }`,
   `precision mediump float;varying vec3 color;varying float fog;varying vec3 world;varying float mat;
   void main(){
    vec3 col=color;
    if(mat>0.5){vec2 t=floor(world.xz*mat);float d=fract(sin(dot(mod(t,vec2(71.0)),vec2(9.12,78.47)))*173.32);col*=.91+d*.17;}
    col=mix(col,vec3(.62,.75,.70),fog*.91);
    gl_FragColor=vec4(col,1.0);
   }`
  ];
  const program=g.createProgram();
  for(const [i,src] of shaders.entries()){
   const shader=g.createShader(i===0?g.VERTEX_SHADER:g.FRAGMENT_SHADER);g.shaderSource(shader,src);g.compileShader(shader);
   if(!g.getShaderParameter(shader,g.COMPILE_STATUS))return null;
   g.attachShader(program,shader);g.deleteShader(shader);
  }
  g.linkProgram(program);if(!g.getProgramParameter(program,g.LINK_STATUS))return null;
  g.useProgram(program);
  const a=Object.fromEntries(['v','c','m'].map(k=>[k,g.getAttribLocation(program,k)]));
  const u=Object.fromEntries(['cam','side','up','forward','pos','yaw','roll'].map(k=>[k,g.getUniformLocation(program,k)]));
  function mesh(arr){
   const b=g.createBuffer();g.bindBuffer(g.ARRAY_BUFFER,b);g.bufferData(g.ARRAY_BUFFER,new Float32Array(arr),g.STATIC_DRAW);return {b,n:arr.length/7};
  }
  function draw(model,pos=[0,0,0],yaw=0,roll=0){
   g.bindBuffer(g.ARRAY_BUFFER,model.b);
   for(const [key,n,off] of [['v',3,0],['c',3,12],['m',1,24]]){g.enableVertexAttribArray(a[key]);g.vertexAttribPointer(a[key],n,g.FLOAT,false,28,off);}
   g.uniform3fv(u.pos,pos);g.uniform1f(u.yaw,yaw);g.uniform1f(u.roll,roll);
   g.drawArrays(g.TRIANGLES,0,model.n);
  }
  function tri(dst,a,b,c,color,mat=0,bright=0){
   const n=norm(cross(sub(b,a),sub(c,a))),d=bright?1:.59+.41*Math.abs(dot(n,light));
   const col=(typeof color==='string'?rgb(color):color).map(x=>x*d);
   for(const v of [a,b,c])dst.push(...v,...col,mat);
  }
  function face(dst,a,b,c,d,h,m=0,bright=0){tri(dst,a,b,c,h,m,bright);tri(dst,a,c,d,h,m,bright);}
  function oval(dst,at,s,h,faces=9,rings=5,twist=0){
   const pt=(i,j)=>{
    const a=2*Math.PI*i/faces,b=Math.PI*j/rings;
    const x=s[0]*Math.cos(a)*Math.sin(b),y=-s[1]*Math.cos(b),z=s[2]*Math.sin(a)*Math.sin(b);
    return [at[0]+x,at[1]+y*Math.cos(twist)-z*Math.sin(twist),at[2]+z*Math.cos(twist)+y*Math.sin(twist)];
   };
   for(let j=0;j<rings;j++)for(let i=0;i<faces;i++){
    const c=typeof h==='function'?h(j,i):h;
    if(j>0)tri(dst,pt(i,j),pt(i+1,j),pt(i+1,j+1),c);
    if(j+1<rings)tri(dst,pt(i,j),pt(i+1,j+1),pt(i,j+1),c);
   }
  }
  function tube(dst,a,b,w1,w2,c,n=7,c2=c){
   const v=norm(sub(b,a)),side=norm(cross(v,Math.abs(v[1])<.9?[0,1,0]:[1,0,0])),up=cross(v,side);
   const p=(base,r,i)=>base.map((x,j)=>x+r*(side[j]*Math.cos(i*Math.PI*2/n)+up[j]*Math.sin(i*Math.PI*2/n)));
   for(let i=0;i<n;i++){
    const v1=p(a,w1,i),v2=p(a,w1,i+1),v3=p(b,w2,i+1),v4=p(b,w2,i);
    face(dst,v1,v2,v3,v4,i%3===0?c2:c);tri(dst,a,v2,v1,c);tri(dst,b,v4,v3,c);
   }
  }
  function box(dst,t,s,h,end=h){
   const [x,y,z]=t,[i,j,k]=s;
   const p=[[x-i,y-j,z-k],[x+i,y-j,z-k],[x+i,y+j,z-k],[x-i,y+j,z-k],[x-i,y-j,z+k],[x+i,y-j,z+k],[x+i,y+j,z+k],[x-i,y+j,z+k]];
   for(const [n,f] of [[0,[0,1,2,3]],[1,[1,5,6,2]],[2,[5,4,7,6]],[3,[4,0,3,7]],[4,[3,2,6,7]],[5,[4,5,1,0]]])face(dst,...f.map(i=>p[i]),n===0||n===4?end:h);
  }
  // Uses the very same painted atlas as the pet in the valley. The only race
  // transform is a 3D-facing sprite card attached to the scooter's deck.
  const cards=new Map(),preparing=new Map();
  function lookForRex(p,i){
   if(p.self)return {variant:sex,stage:ageInfo().stage,skin:color};
   const peer=livePeers[p.uid];
   return peer?dinoPeerLook(peer):{variant:'macho',stage:'Bebé',skin:colors[i%colors.length]};
  }
  function rexCard(look,self=false){
   const key=rexArtKey(look.stage,look.variant)+'/'+look.skin+(self?'/self':'');
   if(cards.has(key))return cards.get(key);
   if(preparing.has(key))return null;
   const art=getReadyRexArt(),current=sceneRef?.textures?.exists('dino')?sceneRef.textures.get('dino').getSourceImage():null;
   function sample(image,retinted){
    if(!image||lost)return null;
    const c=document.createElement('canvas');c.width=160;c.height=144;
    const cx=c.getContext('2d',{willReadFrequently:true});
    const frame=12; // Original tucked-feet jump pose, held while riding.
    cx.drawImage(image,(frame%6)*160,Math.floor(frame/6)*144,160,144,0,0,160,144);
    if(!retinted){
     recolorRex(cx,160,144,look.skin,look.stage==='Anciano',{age:rexAgeIds[look.stage],variant:look.variant});
    }
    const buf=cx.getImageData(0,0,160,144).data;
    let x0=159,x1=0,y0=143,y1=0,count=0;
    for(let y=9;y<139;y++)for(let x=14;x<145;x++)if(buf[(y*160+x)*4+3]>185){x0=Math.min(x,x0);x1=Math.max(x,x1);y0=Math.min(y,y0);y1=Math.max(y,y1);count++;}
    if(count<100)return null;
    const tight=document.createElement('canvas');tight.width=x1-x0+3;tight.height=y1-y0+3;
    tight.getContext('2d').drawImage(c,x0-1,y0-1,tight.width,tight.height,0,0,tight.width,tight.height);
    return tight;
   }
   function ready(image,retinted){
    const sheet=sample(image,retinted);if(!sheet)return null;
    if(cards.size>=12){const [id,old]=cards.entries().next().value;g.deleteTexture(old.texture);cards.delete(id);}
    const texture=g.createTexture();g.bindTexture(g.TEXTURE_2D,texture);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_WRAP_S,g.CLAMP_TO_EDGE);g.texParameteri(g.TEXTURE_2D,g.TEXTURE_WRAP_T,g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MIN_FILTER,g.LINEAR);g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MAG_FILTER,g.LINEAR);
    g.texImage2D(g.TEXTURE_2D,0,g.RGBA,g.RGBA,g.UNSIGNED_BYTE,sheet);
    const card={texture,ratio:sheet.width/sheet.height};cards.set(key,card);return card;
   }
   try{
    if(self&&current&&art&&sceneRef.rexVisualKey===rexArtKey())return ready(current,true);
    const cached=rexArtCache.get(rexArtKey(look.stage,look.variant))?.image;
    if(cached)return ready(cached,false);
    const req=requestRexArt(look.stage,look.variant).then(img=>{if(img)ready(img,false);}).catch(()=>{}).finally(()=>{
     // Back off a missing image instead of issuing a fetch each frame.
     setTimeout(()=>preparing.delete(key),4000);
    });
    preparing.set(key,req);
   }catch(_){preparing.set(key,null);setTimeout(()=>preparing.delete(key),4000);}
   return null;
  }
  function makeProgram(vertex,frag){
   const p=g.createProgram();
   for(const [type,src] of [[g.VERTEX_SHADER,vertex],[g.FRAGMENT_SHADER,frag]]){
    const sh=g.createShader(type);g.shaderSource(sh,src);g.compileShader(sh);
    if(!g.getShaderParameter(sh,g.COMPILE_STATUS))throw Error(g.getShaderInfoLog(sh)||'Rally shader');
    g.attachShader(p,sh);g.deleteShader(sh);
   }
   g.linkProgram(p);if(!g.getProgramParameter(p,g.LINK_STATUS))throw Error('Rally program');
   return p;
  }
  const spr=makeProgram(`precision mediump float;attribute vec2 v;varying vec2 uv;varying float fog;
   uniform vec3 cam,side,up,forward,pos;
   uniform vec2 size;
   uniform float mirror,lean;
   void main(){
    vec2 q=vec2(v.x*size.x,v.y*size.y);
    vec3 world=pos+side*(q.x+q.y*lean)+vec3(0.,q.y,0.);
    vec3 r=world-cam;float z=dot(r,forward);
    gl_Position=vec4(dot(r,side)*1.24,dot(r,up)*1.94,z*1.0043-4.01,z);
    uv=vec2(.5+v.x*mirror,1.-v.y);
    fog=smoothstep(130.0,720.0,z);
   }`,`precision mediump float;varying vec2 uv;varying float fog;uniform sampler2D skin;
   void main(){vec4 c=texture2D(skin,uv);if(c.a<.32)discard;gl_FragColor=vec4(mix(c.rgb,vec3(.62,.75,.70),fog*.91),c.a);}`);
  const sprA=g.getAttribLocation(spr,'v'),sprU=Object.fromEntries(['cam','side','up','forward','pos','size','mirror','lean','skin'].map(k=>[k,g.getUniformLocation(spr,k)]));
  const cardBuffer=g.createBuffer();
  g.bindBuffer(g.ARRAY_BUFFER,cardBuffer);g.bufferData(g.ARRAY_BUFFER,new Float32Array([-.5,0,.5,0,.5,1,-.5,0,.5,1,-.5,1]),g.STATIC_DRAW);
  function paintRiders(riders,eye,side,up,front){
   if(!riders.length)return;
   g.useProgram(spr);g.uniform3fv(sprU.cam,eye);g.uniform3fv(sprU.side,side);g.uniform3fv(sprU.up,up);g.uniform3fv(sprU.forward,front);
   g.activeTexture(g.TEXTURE0);g.uniform1i(sprU.skin,0);
   // WebGL attributes from the wider terrain mesh must not read the card VBO.
   for(const i of Object.values(a))if(i!==sprA)g.disableVertexAttribArray(i);
   g.bindBuffer(g.ARRAY_BUFFER,cardBuffer);g.enableVertexAttribArray(sprA);g.vertexAttribPointer(sprA,2,g.FLOAT,false,8,0);
   g.enable(g.BLEND);g.blendFunc(g.SRC_ALPHA,g.ONE_MINUS_SRC_ALPHA);
   for(const {card,pos,height,mirror,lean} of riders){
    g.bindTexture(g.TEXTURE_2D,card.texture);g.uniform3fv(sprU.pos,pos);g.uniform2f(sprU.size,height*card.ratio,height);
    g.uniform1f(sprU.mirror,mirror);g.uniform1f(sprU.lean,lean);g.drawArrays(g.TRIANGLES,0,6);
   }
   g.disable(g.BLEND);
  }
  function raceScooter(skin,sideColor){
   const out=[],blue=sideColor,black='#23333e',steel='#8db4bc',chrome='#e1ecce',plate='#344a55';
   // Wide tyres, real fork and rear fender. This is a kick scooter, not a kart.
   for(const [z,r] of [[-13,4.35],[15,4.7]]){
    tube(out,[-2.35,r,z],[2.35,r,z],r,r,black,13,'#40535b');
    tube(out,[-2.61,r,z],[2.61,r,z],r*.65,r*.65,steel,11,'#bdc9ab');
    tube(out,[-2.80,r,z],[2.80,r,z],r*.30,r*.30,blue,8);
    tube(out,[-2.93,r,z],[2.93,r,z],r*.11,r*.11,chrome,6);
   }
   box(out,[0,4.20,-.9],[5.3,1.35,12.4],black,blue);
   box(out,[0,5.63,-.9],[4.4,.15,9.3],plate);
   for(const sign of [-1,1]){
    tube(out,[sign*4.85,4.9,-12],[sign*4.85,4.9,10],.55,.55,blue,5,chrome);
    tube(out,[sign*1.65,4.8,14.4],[sign*1.65,17.1,13.3],1.22,.91,steel,7,chrome);
   }
   tube(out,[0,4.6,10.0],[0,9.1,14.1],2.08,1.37,blue,8);
   tube(out,[0,9,14],[0,24,12.4],1.43,1.12,blue,8,chrome);
   tube(out,[-9.3,24.1,12.4],[9.3,24.1,12.4],.94,.94,chrome,8);
   for(const sign of [-1,1])tube(out,[sign*6.7,24.1,12.4],[sign*10,24.1,12.4],1.25,1.25,black,8);
   box(out,[0,23.2,13.8],[2.85,1.65,.85],black,blue);
   box(out,[0,23.2,14.7],[2.15,1.04,.21],'#faf2b6');
   box(out,[0,7.8,-13.1],[3.75,.72,3.8],blue,chrome);
   box(out,[0,7.3,-17.1],[2.8,.82,.39],'#b54d50','#ff7c68');
   box(out,[0,3.15,-7],[4.6,.38,4.5],plate);
   return mesh(out);
  }
  const geo=[],roadR=35.5,samples=rexRallyCourse.points;
  const offset=(s,w,y=0)=>{const a=rexRallyPoint(s);return [a.x-a.dy*w,hill(s)+y,a.y+a.dx*w];};
  const shade=['#ba9267','#b08b65','#b58f67','#c09970','#ac865f','#b18b67'];
  for(let i=0;i<samples.length;i++){
   const s=samples[i].s,t=i+1<samples.length?samples[i+1].s:total;
   const row=(l,r,h,m=0,y=0,e=0)=>face(geo,offset(s,l,y),offset(s,r,e),offset(t,r,e),offset(t,l,y),h,m);
   const outer=(u,x)=>{const a=offset(u,x);a[1]=-13.04;return a;};
   face(geo,outer(s,-90),offset(s,-42,-.31),offset(t,-42,-.31),outer(t,-90),'#607e52',.8);
   face(geo,offset(s,42,-.31),outer(s,90),outer(t,90),offset(t,42,-.31),'#607e52',.8);
   row(-42,-roadR,i%4<2?'#dec69e':'#a35c49',.31,-.23,-.01);
   row(roadR,42,i%4<2?'#dec69e':'#a35c49',.31,-.01,-.23);
   row(-roadR,roadR,shade[Math.floor(i/17)%shade.length],1.4);
   row(-34,-32,'#dec392',.31,.10,.10);row(32,34,'#dec392',.31,.10,.10);
   if(i<2)for(let k=0;k<8;k++){const l=-35+8.75*k;row(l,l+8.75,(i+k)%2?'#f7e8c1':'#394b4b',0,.17,.17);}
   if(i%10>7)row(-.32,.32,'#d7b58b',.3,.10,.10);
  }
  const flat=-13;
  for(let x=-600;x<1050;x+=65)for(let z=-640;z<940;z+=65){
   const v=Math.abs(Math.sin(x*11+z*.51)),color=v>.71?'#617e58':v>.45?'#6c845c':'#648059';
   face(geo,[x,flat,z],[x+65,flat,z],[x+65,flat,z+65],[x,flat,z+65],color,.64);
  }
  let seed=127;
  const rand=()=>{seed=(seed*48271)%2147483647;return seed/2147483647;};
  for(let i=0;i<118;i++){
   const s=randomS(i),sign=i%2?1:-1,loc=offset(s,sign*(50+rand()*74));
   if(samples.some(p=>Math.hypot(p.x-loc[0],p.y-loc[2])<47))continue;
   const [x,y,z]=loc,h=10+rand()*23;
   if(i%4===0){
    oval(geo,[x,y+1,z],[5+h*.35,h*.30,5+h*.33],(j,i)=>i%3===0?'#687a73':'#475955',6,4);continue;
   }
   tube(geo,[x,y-4,z],[x+1,y+h,z],h*.11,h*.054,'#6f5541',5,'#aa8b65');
   if(i%3===0){
    for(let j=0;j<5;j++){
     const a=j*6.283/5,ex=x+Math.sin(a)*h*.6,ez=z+Math.cos(a)*h*.6;
     tube(geo,[x,y+h,z],[ex,y+h*.94,ez],3.2,1.35,'#477a61',5,'#70a578');
     const l=[ex+Math.cos(a)*4,y+h*.86,ez-Math.sin(a)*4],r=[ex-Math.cos(a)*4,y+h*.86,ez+Math.sin(a)*4];
     tri(geo,[x,y+h+1,z],l,[ex,y+h*.56,ez],'#729873');
     tri(geo,[x,y+h+1,z],[ex,y+h*.56,ez],r,'#567f66');
    }
   }else{
    oval(geo,[x,y+h,z],[h*.52,h*.48,h*.53],(j,i)=>j<2?'#326459':i%3===0?'#74a475':'#518967',7,4);
    oval(geo,[x-h*.28,y+h*.83,z+1],[h*.35,h*.32,h*.35],'#4c7c62',7,4);
   }
  }
  function randomS(i){return (i*37.7+rand()*16)%total;}
  for(let i=0;i<47;i++){
   const x=-240+rand()*1120,z=-340+rand()*910;
   if(samples.some(p=>Math.hypot(p.x-x,p.y-z)<106))continue;
   const h=12+rand()*47;oval(geo,[x,-6,z],[h*.7,h*.52,h*.68],i%2?'#4c6b65':'#668479',6,3);
  }
  function cone(x,z,base,top,h,palette){
   const n=13;
   for(let i=0;i<n;i++){
    const a=i*Math.PI*2/n,b=(i+1)*Math.PI*2/n;
    const pt=(v,r,y)=>[x+Math.cos(v)*r,y,z+Math.sin(v)*r];
    face(geo,pt(a,base,-8),pt(b,base,-8),pt(b,top,h+(((i+1)%n)%3)*3),pt(a,top,h+(i%3)*3),palette[i%palette.length],.18);
   }
  }
  cone(-182,-196,183,25,149,['#485b63','#596465','#647071','#655b5b']);
  cone(155,-365,168,12,126,['#627875','#5a706f','#6c8780']);
  cone(486,-365,183,15,113,['#647d76','#6c8985','#536d73']);
  const vent=[-177,150,-171];
  for(let i=0;i<6;i++)oval(geo,[vent[0]+6+i*5,vent[1]+11+i*7,vent[2]-i*5],[9+i*2,4+i*1.25,10+i*2],i%2?'#c3c4ae':'#b0bcb2',7,4);
  tri(geo,[-168,151,-179],[-188,155,-171],[-178,122,-138],'#eaa663',.3,1);
  tri(geo,[-183,148,-174],[-187,117,-136],[-178,122,-138],'#c97a50',.2,1);
  for(const [kind,styles] of [['wet',rexRallyCourse.puddles],['ramp',rexRallyCourse.ramps]]){
   for(const [at,lane] of styles){
    const s=at*total,e=s+(kind==='wet'?38:24),m=s+6;
    if(kind==='wet'){
     face(geo,offset(s,lane-6,.24),offset(m,lane+10,.24),offset(e,lane+11,.24),offset(e-6,lane-12,.24),'#5f8380',.7,1);
     face(geo,offset(s+4,lane-2,.26),offset(m,lane+6,.26),offset(s+13,lane+7,.26),offset(s+12,lane+1,.26),'#a6bbb0',.4,1);
    }else{
     const a=offset(s,lane-12,.18),b=offset(s,lane+12,.18),c=offset(e,lane+12,3.6),d=offset(e,lane-12,3.6);
     face(geo,a,b,c,d,'#e4a95c',.48);
     tri(geo,a,d,offset(e,lane-12,.2),'#885345');tri(geo,b,c,offset(e,lane+12,.2),'#885345');
     const l=offset(s+7,lane-9,1.41),p=offset(s+17,lane,2.8),r=offset(s+7,lane+9,1.41),b0=offset(s+5,lane,1.0);
     face(geo,l,p,r,b0,'#ffecb3',0,1);
    }
   }
  }
  for(const a of [-41,41]){
   const pos=offset(8,a,-.6);
   tube(geo,pos,[pos[0],pos[1]+37,pos[2]],3.2,2.5,'#77624f',6,'#a99566');
   oval(geo,[pos[0],pos[1]+37,pos[2]],[4.2,4.2,4.2],'#eed19c',7,4);
  }
  face(geo,offset(8,-43,32),offset(8,43,32),offset(8,43,40),offset(8,-43,40),'#315a50',.3);
  face(geo,offset(8,-43,38),offset(8,43,38),offset(8,43,40.5),offset(8,-43,40.5),'#d5a866',0,1);
  // Basalt walls and a timber crossing over a lava stream: close landmarks,
  // readable from the saddle, not small scenery on the horizon.
  function roadPiece(s,t,l,r,raise,h,m=0){
   face(geo,offset(s,l,raise),offset(s,r,raise),offset(t,r,raise),offset(t,l,raise),h,m);
  }
  for(const [a,b,side] of [[.092,.235,-1],[.13,.225,1],[.64,.745,1]]){
   for(let v=total*a;v<total*b;v+=13){
    const t=Math.min(total*b,v+13),k=side*(59+4*Math.sin(v*.13)),far=k+side*(42+10*Math.sin(v*.09));
    const h=21+19*Math.sin(Math.PI*(v/total-a)/(b-a))+6*Math.sin(v*.11),h2=21+19*Math.sin(Math.PI*(t/total-a)/(b-a))+6*Math.sin(t*.11);
    const c=Math.floor(v/13)%3,colors=['#54505b','#665763','#776067'];
    face(geo,offset(v,k,-3),offset(t,k,-3),offset(t,k+side*7,h2),offset(v,k+side*7,h),colors[c],.44);
    face(geo,offset(v,k+side*7,h),offset(t,k+side*7,h2),offset(t,far,h2-5),offset(v,far,h-5),'#63555d',.29);
    face(geo,offset(v,far,h-5),offset(t,far,h2-5),offset(t,far,-9),offset(v,far,-9),'#645859',.35);
    face(geo,offset(v,k+.12*side,h*.56),offset(t,k+.12*side,h2*.56),offset(t,k+side*4,h2*.50),offset(v,k+side*4,h*.50),'#9d7165',.45);
   }
  }
  for(let v=total*.288;v<total*.347;v+=4.2){
   const t=Math.min(v+4.4,total*.347),j=Math.floor(v/4.2)%4;
   roadPiece(v,t,-39,39,.32,['#ad7653','#aa7452','#a06d4d','#bd8157'][j],.68);
   roadPiece(v,v+.45,-38.5,38.5,.38,'#6a4e40',.1);
   for(const side of [-1,1]){
    roadPiece(v,t,Math.min(side*76,side*40),Math.max(side*76,side*40),-1.6,j%2?'#e68449':'#cf6542',.36);
    if(j===0)roadPiece(v+.2,v+2,Math.min(side*72,side*46),Math.max(side*72,side*46),-1.48,'#f8b459',.18);
    const l=offset(v,side*42,.31),a=offset(v,side*42,8.5),b=offset(t,side*42,8.5);
    tube(geo,a,b,1.08,1.08,'#65525a',5,'#aa8e75');
    if(j===0)tube(geo,l,offset(v,side*42,10.5),1.52,1.38,'#58434b',5,'#887060');
   }
  }
  // Banner over the starting grid and guide posts for the canyon entrance.
  for(const [at,n] of [[.09,-1],[.10,1],[.282,1],[.352,-1],[.635,1]]){
   const x=at*total,w=n*49,p=offset(x,w,0);
   tube(geo,p,offset(x,w,12),2.1,1.7,'#405152',6);
   const pos=offset(x,w,13.3);
   oval(geo,pos,[2.8,2.4,2.8],'#f6c371',6,4);
  }
  const landscape=mesh(geo),models=new Map(),rest={s:0,lane:0,speed:0},shadow=[];
  for(let i=0;i<16;i++){
   const circle=j=>[9*Math.cos(j*Math.PI/8),0,18*Math.sin(j*Math.PI/8)];
   tri(shadow,[0,0,0],circle(i),circle(i+1),'#685947',0,1);
  }
  const shadeMesh=mesh(shadow);
  g.enable(g.DEPTH_TEST);g.depthFunc(g.LEQUAL);g.clearColor(0,0,0,0);
  screen.prepend(view);
  function resize(){
   const w=screen.clientWidth;
   if(!w)return;const next=Math.max(480,Math.min(752,Math.round(w*1.65)));
   if(next!==view.width){view.width=next;view.height=Math.round(next/720*460);}
  }
  function display(players,own,steer,time,dt,active){
   if(lost||g.isContextLost())return false;
   resize();g.viewport(0,0,view.width,view.height);g.clear(g.COLOR_BUFFER_BIT|g.DEPTH_BUFFER_BIT);g.useProgram(program);
   const ownPos=own??rest,s=ownPos.showS??ownPos.s,lane=ownPos.showLane??ownPos.lane;
   const q=rexRallyPoint(s),q1=rexRallyPoint(s+28);
   camLane+=(lane*.79-camLane)*Math.min(1,dt*7);
   const far=56+Math.min(135,ownPos.speed??0)*.105,hillY=hill(s);
   const eye=[q.x-q.dx*far-q.dy*(camLane-19),hillY+34,q.y-q.dy*far+q.dx*(camLane-19)];
   const aim=[q1.x-q1.dy*lane*.54,hillY+11,q1.y+q1.dx*lane*.54];
   const front=norm(sub(aim,eye)),right=norm(cross(front,[0,1,0])),up=cross(right,front);
   const bank=steer*.032,cs=Math.cos(bank),sn=Math.sin(bank);
   g.uniform3fv(u.cam,eye);g.uniform3fv(u.forward,front);
   g.uniform3fv(u.side,right.map((v,i)=>v*cs+up[i]*sn));g.uniform3fv(u.up,up.map((v,i)=>v*cs-right[i]*sn));
   draw(landscape);
   const cars=own?players:[{uid:'preview',self:true,...rest}],riders=[];
   for(const [i,p] of cars.entries()){
    const ss=p.showS??p.s,l=p.showLane??p.lane,a=rexRallyPoint(ss),self=p===own||p.self;
    const x=a.x-a.dy*l,z=a.y+a.dx*l,y=hill(ss),yaw=Math.atan2(a.dx,a.dy);
    const jump=active&&p.boost>.26?Math.sin(Math.PI*rexRallyClamp((.77-p.boost)/.51,0,1))*9:0;
    draw(shadeMesh,[x,y+.32,z],yaw);
    const look=lookForRex({...p,self},i),vehicle='slot-'+i;
    if(!models.has(vehicle))models.set(vehicle,raceScooter(look.skin,['#4fa9aa','#dc8b54','#69a55c','#9975b1'][i%4]));
    const bob=active&&p.speed>25?Math.sin(ss*.71)*.4:Math.sin(time/460)*.22;
    const rideY=y+.6+jump+bob;
    draw(models.get(vehicle),[x,rideY,z],yaw+(self?steer*.14:0),self?steer*.13:0);
    const card=rexCard(look,self);if(card){
     const height=({'Bebé':23,'Joven':26,'Adulto':29,'Anciano':30})[look.stage]??23;
     const headingOnScreen=a.dx*right[0]+a.dy*right[2],flip=headingOnScreen<-.17?-1:headingOnScreen>.17?1:p.cardDir??1;
     p.cardDir=flip;
     riders.push({card,pos:[x-.40*a.dx,rideY+5.33,z-.40*a.dy],height,mirror:flip,lean:self?steer*.15:0});
    }
   }
   paintRiders(riders,eye,right.map((v,i)=>v*cs+up[i]*sn),up.map((v,i)=>v*cs-right[i]*sn),front);
   view.dataset.riders=String(riders.length);
   view.hidden=false;return true;
  }
  return {display};
 }
 let background,scenery,road=[],lookAhead=0,camLane=0,lastDirt=0,particles=[],preview,flashAt=0,lastLap=0,horizonGlide=166;
 function resetChase(){camLane=0;lookAhead=0;lastDirt=0;particles=[];preview=null;flashAt=0;lastLap=0;horizonGlide=166;}
 const rallyCanvasRex=new Map();
 function canvasRex(r,i,self){
  const peer=self?null:livePeers[r.uid];
  const look=self?{stage:ageInfo().stage,variant:sex,skin:color}:peer?dinoPeerLook(peer):{stage:'Bebé',variant:'macho',skin:colors[i%colors.length]};
  const key=rexArtKey(look.stage,look.variant)+'/'+look.skin;
  const entry=rallyCanvasRex.get(key);
  if(entry?.img||entry?.retry>performance.now())return entry.img;
  function paintOriginal(image,tinted){
   if(!image)return null;
   const box=sheet(160,144,c=>{
    c.drawImage(image,0,288,160,144,0,0,160,144);
    if(!tinted)recolorRex(c,160,144,look.skin,look.stage==='Anciano',{age:rexAgeIds[look.stage],variant:look.variant});
   });
   if(rallyCanvasRex.size>=12)rallyCanvasRex.delete(rallyCanvasRex.keys().next().value);
   rallyCanvasRex.set(key,{img:box});return box;
  }
  try{
   if(self&&sceneRef?.rexVisualKey===rexArtKey()&&sceneRef.textures?.exists('dino'))return paintOriginal(sceneRef.textures.get('dino').getSourceImage(),true);
   const ready=rexArtCache.get(rexArtKey(look.stage,look.variant))?.image;
   if(ready)return paintOriginal(ready,false);
   rallyCanvasRex.set(key,{retry:performance.now()+7000});
   void requestRexArt(look.stage,look.variant).then(img=>{if(img)paintOriginal(img,false);}).catch(()=>{});
  }catch(_){}
  return null;
 }
 function canvasRallyVehicle(c,x,y,k,r,i,self,lean=0){
  c.save();c.translate(x,y);c.rotate(lean);c.scale(k,k);
  ellipse(c,'#222d2e8c',0,1,39,9);
  c.fillStyle='#21313a';c.fillRect(-28,-20,12,23);c.fillRect(20,-19,12,22);
  poly(c,'#2d4450',-28,0,-31,-17,-14,-24,36,-21,38,-13,28,2);
  poly(c,colors[i%colors.length],-28,-17,-13,-23,34,-23,38,-16,26,-11,-24,-10);
  c.strokeStyle='#c9d7bb';c.lineWidth=5;c.beginPath();c.moveTo(23,-17);c.lineTo(22,-62);c.lineTo(36,-63);c.stroke();
  c.strokeStyle='#273e49';c.lineWidth=4;c.beginPath();c.moveTo(16,-62);c.lineTo(33,-63);c.stroke();
  const sprite=canvasRex(r,i,self);
  if(sprite)c.drawImage(sprite,-57,-115,120,108);
  c.restore();
 }
 function rearScene(now,dt,players,me,turning,counter,active){
  const p=me??{s:0,lane:0,speed:0},t=performance.now();
  const racing=active&&!counter&&!p.finish,realSpeed=p.speed??0;
  const s=p.showS??p.s,lane=p.showLane??p.lane,follow=s-68,heading=curved(s+4),back=rexRallyPoint(follow);
  const turnDiff=heading.dx*curved(s+65).dy-heading.dy*curved(s+65).dx;
  lookAhead+=(turnDiff-lookAhead)*Math.min(1,dt*4);
  camLane+=(lane*.54-camLane)*Math.min(1,dt*7);
  const horizon=166+(hill(s+70)-hill(s))*1.28;
  horizonGlide+=(horizon-horizonGlide)*Math.min(1,dt*4);
  const skyX=180+rexRallyClamp(heading.dx*115+lookAhead*50,-143,143);
  const skyY=Math.max(151,Math.min(178,horizonGlide));
  paint.drawImage(background,skyX,0,720,244,0,0,720,skyY+17);
  paint.fillStyle='#56775b';paint.fillRect(0,skyY+16,720,460-skyY);
  const at=rexRallyPoint(s),axis={x:heading.dy*-1,y:heading.dx};
  const camH=hill(s)+39,center=(back.x-at.x)*axis.x+(back.y-at.y)*axis.y+camLane;
  const total=rexRallyCourse.total;
  function project(v,k,zOverride){
   const q=rexRallyPoint(v),vx=q.x-at.x,vy=q.y-at.y;
   const tangentDot=rexRallyClamp(q.dx*heading.dx+q.dy*heading.dy,.51,1);
   const z=zOverride??(v-follow);
   const f=385/Math.max(14,z);
   return {x:360+f*(vx*axis.x+vy*axis.y-center+k*tangentDot-lookAhead*11),y:skyY+f*(camH-hill(v)),f};
  }
  let bottom=rearHeight+3;road.length=0;
  const start=Math.floor((follow+14)/6)*6;
  for(let i=1;i<=88;i++){
   const v=start+i*6,proj=project(v,0);
   if(proj.y>=bottom)continue;
   if(road.length){
    const old=road.at(-1),v0=old.v,p0=old.p;
    const al=project(v0,-42),ar=project(v0,42),bl=project(v,-42),br=project(v,42);
    const y0=Math.min(rearHeight+2,p0.y+.6),y1=proj.y-.55,tint=Math.floor(((v%total+total)%total)/12)%2;
    paint.fillStyle=tint?'#547353':'#587957';paint.fillRect(0,y1,720,y0-y1);
    poly(paint,tint?'#d8bd8b':'#aa7855',al.x,al.y+1,ar.x,ar.y+1,br.x,br.y-1,bl.x,bl.y-1);
    const l=project(v0,-36),r=project(v0,36),l1=project(v,-36),r1=project(v,36);
    poly(paint,tint?'#b18d68':'#b5916c',l.x,l.y+1,r.x,r.y+1,r1.x,r1.y-1,l1.x,l1.y-1);
    const detail=Math.abs(Math.sin(v*1.7)),side=tint?-1:1;
    if(v-follow<235&&detail>.61){
     const n=project(v,(detail-.73)*90*side);
     paint.fillStyle='#67452d45';paint.fillRect(n.x,n.y,Math.max(1,n.f*2),Math.max(1,n.f*.40));
    }
    const progress=((v%total)+total)%total/total;
    if(progress<.006){
     for(let j=0;j<8;j++){
      const left=-36+j*9,right=left+9;
      const a=project(v0,left),b=project(v0,right),c=project(v,right),d=project(v,left);
      poly(paint,(j+i)%2?'#f8eaca':'#2e3b40',a.x,a.y,b.x,b.y,c.x,c.y,d.x,d.y);
     }
    }
   }
   road.push({v,p:proj});bottom=proj.y;
  }
  // Draw only the visible stretch, farthest first. Flatten the track decals
  // into the same projected road rather than painting a static windshield overlay.
  const things=[];
  for(const {v} of road){
   const index=Math.round(v/6),idx=((index%219)+219)%219;
   if(idx%6!==0)continue;
   for(const side of [-1,1]){
    const rnd=(idx*31+(side+1)*6)%19;
    const q=project(v,side*(49+rnd*1.23));
    if(q.y>=144&&q.y<rearHeight+60&&q.x>-150&&q.x<870)things.push({k:'fern',q,v,n:rnd%3});
   }
   if(idx%12===0){
    const q=project(v,idx%24===0?-47:47);
    if(q.y<rearHeight+28)things.push({k:'marker',q,v});
   }
  }
  for(const [k,markers] of [['mud',rexRallyCourse.puddles],['ramp',rexRallyCourse.ramps]]){
   for(const [frac,lateral] of markers)for(const lap of [Math.floor(follow/total),Math.floor(follow/total)+1]){
    const v=(lap+frac)*total+11;if(v-follow<25||v-follow>maxView)continue;
    things.push({k,v,lateral,q:project(v,lateral)});
   }
  }
  for(const [i,r] of players.entries()){
   if(r===me)continue;const v=r.showS??r.s;if(v-follow<28||v-follow>maxView)continue;
   things.push({k:'racer',v,q:project(v,r.showLane??r.lane),n:i,r});
  }
  const gate=Math.ceil((s-8)/total)*total;
  if(gate-follow>45&&gate-follow<maxView)things.push({k:'gate',q:project(gate,0),v:gate});
  things.sort((a,b)=>b.v-a.v);
  for(const o of things){
   const q=o.q;
   if(o.k==='fern'){
    const f=Math.min(3,q.f*.15),img=scenery[o.n];
    paint.drawImage(img,q.x-50*f,q.y-128*f,100*f,132*f);
   }else if(o.k==='gate'){
    const a=project(o.v,-40),b=project(o.v,40),h=29*q.f;
    if(h>4){
     const bar=5*q.f;
     paint.fillStyle='#504341';paint.fillRect(a.x-bar,a.y-h,bar,a.y-(a.y-h)+2);paint.fillRect(b.x,b.y-h,bar,h+2);
     paint.fillStyle='#93684d';paint.fillRect(a.x-bar,a.y-h,bar*.45,h+1);paint.fillRect(b.x,b.y-h,bar*.45,h+1);
     paint.fillStyle='#2e5048';paint.fillRect(a.x-bar,a.y-h,b.x-a.x+2*bar,bar*2.7);
     paint.fillStyle='#e7c68c';paint.fillRect(a.x-bar,a.y-h,b.x-a.x+2*bar,Math.max(1,bar*.13));
     if(q.f>1.3){paint.font='900 '+3.5*q.f+'px system-ui';paint.fillStyle='#fff1cc';paint.textAlign='center';paint.fillText('REX RALLY',q.x,a.y-h+3.65*q.f);paint.textAlign='left';}
    }
   }else if(o.k==='marker'){
    const w=2*q.f,h=7*q.f;paint.fillStyle='#3d5144';paint.fillRect(q.x-w/2,q.y-h,w+1,h);paint.fillStyle='#efd396';paint.fillRect(q.x-w/2,q.y-h,w+1,h*.35);
   }else if(o.k==='racer'){
    const f=Math.min(1.34,q.f*.175);
    canvasRallyVehicle(paint,q.x,q.y,f,o.r,o.n,false);
    if(f>.26){
     paint.font='700 '+Math.max(12,Math.min(19,f*19))+'px system-ui';paint.textAlign='center';
     const name=String(o.r.name||'').slice(0,20);
     paint.lineWidth=3;paint.strokeStyle='#20353a';paint.strokeText(name,q.x,q.y-131*f-6);paint.fillStyle='#f7f0d7';paint.fillText(name,q.x,q.y-131*f-6);paint.textAlign='left';
    }
   }else{
    const v=o.v,n=o.lateral,a=project(v-10,n-12),b=project(v-10,n+12),c=project(v+10,n+12),d=project(v+10,n-12);
    if(o.k==='ramp'){
     poly(paint,'#704c44',a.x-2,a.y+3,b.x+2,b.y+3,c.x,c.y,d.x,d.y);
     poly(paint,'#d39650',a.x,a.y,b.x,b.y,c.x,c.y,d.x,d.y);
     const l=project(v,n-9),m=project(v+6,n),r=project(v,n+9),z=project(v-3,n);
     poly(paint,'#ffe7a7',l.x,l.y,m.x,m.y,r.x,r.y,z.x,z.y);
    }else{
     ellipse(paint,'#526e6b9c',q.x,q.y+1,Math.max(2,11*q.f),Math.max(1,Math.abs(a.y-d.y)*.49));
     ellipse(paint,'#b4d7c531',q.x-2*q.f,q.y-1,Math.max(1,6*q.f),Math.max(1,Math.abs(a.y-d.y)*.19));
    }
   }
  }
  const bob=racing?(Math.sin(s*.37)*1.5+Math.sin(s*.88)*.85):Math.sin(now/380)*1.15;
  const wheelX=rexRallyClamp(360+lane*2.35-lookAhead*12,253,467),wheelY=rearHeight-31+bob;
  if(racing&&t-lastDirt>33&&realSpeed>35){
   lastDirt=t;particles.push({x:wheelX+(Math.random()-.5)*25,y:wheelY+1,age:0,dx:(Math.random()-.5)*116,boost:p.boost>0});
  }
  for(let i=particles.length-1;i>=0;i--){
   const dust=particles[i];dust.age+=dt;if(dust.age>.24){particles.splice(i,1);continue;}
   dust.x+=dust.dx*dt;dust.y+=95*dt;
   paint.globalAlpha=(1-dust.age/.24)*.62;ellipse(paint,dust.boost?'#ffcd70':'#f1d29a',dust.x,dust.y,3+dust.age*15,2+dust.age*7);paint.globalAlpha=1;
  }
  const air=racing&&p.boost>.26?Math.sin(Math.PI*rexRallyClamp((.77-p.boost)/.51,0,1))*23:0;
  if(air>1)ellipse(paint,'#202d2c50',wheelX,wheelY+3,42-air*.67,8-air*.16);
  canvasRallyVehicle(paint,wheelX,wheelY-air,1.35,me??p,Math.max(0,players.indexOf(me)),true,turning*.20-lookAhead*.09);
  if(p.boost>.02){
   paint.strokeStyle='#fff0bb8f';paint.lineWidth=2;
   for(let i=0;i<6;i++){const side=i%2?-1:1,x=360+side*(135+i*31),y=rearHeight-((s*4+i*43)%113);paint.beginPath();paint.moveTo(x,y);paint.lineTo(x+side*25,y+21);paint.stroke();}
  }
  if(active&&!counter&&p.s>total&&lastLap===1){flashAt=t;lastLap=2;}else if(lastLap===0)lastLap=1;
  if(active&&flashAt&&t-flashAt<1100&&!p.finish){
   paint.font='900 30px system-ui';paint.textAlign='center';paint.lineWidth=4;paint.strokeStyle='#213837';paint.strokeText('¡ÚLTIMA VUELTA!',360,145);paint.fillStyle='#fff0ba';paint.fillText('¡ÚLTIMA VUELTA!',360,145);paint.textAlign='left';
  }
 }
 function draw(now){
  if(!panel.open)return;
  frame=requestAnimationFrame(draw);const dt=Math.min(.05,Math.max(0,(now-last)/1000));last=now;
  if(mode==='practice'&&now>=clock){
   const p=race.players[0];p.turn=turn;steps+=dt*1000;
   for(const other of race.players.slice(1)){
    const pos=other.s/rexRallyCourse.total,goal=Math.sin(pos*14+other.npc*2+steps*.0012)*24;
    other.turn=Math.abs(goal-other.lane)>7?Math.sign(goal-other.lane):0;
    rexRallyStep(other,dt*(.9-other.npc*.035),steps);
   }
   rexRallyStep(p,dt,steps);if(p.finish)finish(race);
  }
  if(mode==='online'){
   if(document.hidden||!liveRosterReady()||liveRoom!==WORLD_LIVE_REQUEST||now-sample>5700){
    leave();buttons();info.textContent='Se perdió la conexión a la carrera. Puedes volver a buscar o practicar.';
   }else if(now-at>=145){at=now;send('rex_rally_input',{turn});}
  }
  let counter='',label='Volcán Humeante';
  const uid=race?.players?.[0]?.uid==='me'?'me':String(liveSelf??'');
  if(mode==='practice'&&now<clock)counter=String(Math.max(1,Math.ceil((clock-now)/1000)));
  if(mode==='online'&&race){
   if(!race.start)label=race.players.length+'/4 en la salida · '+Math.max(0,Math.ceil((race.waiting-race.now-now+sample)/1000))+' s';
   else if(race.start>race.now+now-sample)counter=String(Math.max(1,Math.ceil((race.start-race.now-now+sample)/1000)));
  }
  const show=race?.players??[];
  const own=show.find(p=>String(p.uid)===uid);
  if(own&&!counter&&(mode==='practice'||mode==='online'&&race.start)){
   const lap=Math.min(2,Math.floor(own.s/rexRallyCourse.total)+1);
   const elapsed=own.finish||Math.max(0,mode==='practice'?steps:race.now-race.start+now-sample);
   label='Vuelta '+lap+'/2   ·   '+timeText(elapsed)+(mode==='online'?'   ·   '+(rank(show).indexOf(own)+1)+'º / '+show.length:'');
  }
  for(const p of show){
   const mix=Math.min(1,dt*11),ownRider=p===own;
   const predict=mode==='online'&&race.start&&!counter&&!p.finish;
   if(predict&&ownRider){
    if(!preview)preview={...rexRallyStart(),s:p.s,lane:p.lane,speed:p.speed};
    preview.turn=turn;rexRallyStep(preview,dt,1);
    const guess=p.s+Math.min(160,now-sample)*p.speed/1000;
    preview.s+=(guess-preview.s)*Math.min(1,dt*13);
    preview.lane+=(p.lane-preview.lane)*Math.min(1,dt*(turn?4:11));
    preview.finish=0;p.showS=preview.s;p.showLane=preview.lane;
   }else{
    const goal=p.s+(predict?Math.min(140,now-sample)*p.speed/1000:0);
    p.showS=mode==='online'?(p.showS??p.s)+(goal-(p.showS??p.s))*mix:p.s;
    p.showLane=mode==='online'?(p.showLane??p.lane)+(p.lane-(p.showLane??p.lane))*mix:p.lane;
   }
  }
  paint.clearRect(0,0,rearWidth,rearHeight);
  let in3d=false;
  try{in3d=!!retro?.display(show,own,turn,now,dt,!!mode&&!counter);}catch(_){panel.querySelector('.rally-retro-world')?.setAttribute('hidden','');retro=null;}
  canvas.dataset.rallyView=in3d?'3d':'canvas';
  if(!in3d)rearScene(now,dt,show,own,turn,counter,!!mode);
  paint.fillStyle='#182a2be8';paint.beginPath();paint.roundRect(14,14,350,48,13);paint.fill();
  paint.font='800 24px system-ui';paint.fillStyle='#fff0cc';paint.fillText(label,29,46);
  if(own&&mode){paint.fillStyle='#182a2be8';paint.beginPath();paint.roundRect(570,14,136,48,13);paint.fill();
   paint.fillStyle='#fff0cc';paint.textAlign='right';paint.font='800 23px system-ui';paint.fillText(Math.round(own.speed*.25)+' km/h',690,45);paint.textAlign='left';}

  if(counter){paint.fillStyle='#17282bf0';paint.beginPath();paint.arc(360,200,40,0,7);paint.fill();paint.fillStyle='#fff0bb';paint.font='800 44px system-ui';paint.textAlign='center';paint.fillText(counter,360,215);paint.textAlign='left';}
 }
 function open(){
  if(!panel){
   panel=document.createElement('dialog');panel.className='rex-rally';panel.ariaLabelledBy='rexRallyTitle';
   panel.innerHTML='<header><div><small>CIRCUITO DEL VOLCÁN</small><h2 id="rexRallyTitle">🛴 Rex Rally</h2></div><button type="button" class="rex-rally-close" aria-label="Salir de Rex Rally">×</button></header><div class="rex-rally-screen"><canvas class="rally-hud" width="720" height="460" aria-label="Circuito del volcán visto desde detrás de tu patinete"></canvas></div><p class="rex-rally-info" role="status"></p><ol aria-label="Resultados"></ol><div class="rex-rally-menu"><button type="button">Practicar</button><button type="button">Buscar carrera online</button></div><div class="rex-rally-controls" hidden><button type="button" aria-label="Girar a la izquierda">◀</button><span>Gira con las flechas</span><button type="button" aria-label="Girar a la derecha">▶</button></div>';
   document.body.append(panel);canvas=panel.querySelector('.rally-hud');paint=canvas.getContext('2d');try{retro=rexRallyRetro(panel.querySelector('.rex-rally-screen'));}catch(_){retro=null;}background=skyArt();scenery=[0,1,2].map(fernArt);
   info=panel.querySelector('p');list=panel.querySelector('ol');controls=panel.querySelector('.rex-rally-controls');
   [practice,join]=panel.querySelectorAll('.rex-rally-menu button');close=panel.querySelector('.rex-rally-close');
   practice.onclick=()=>start('practice');join.onclick=()=>start('online');close.onclick=dismiss;
   panel.addEventListener('cancel',e=>{e.preventDefault();dismiss();});
   controls.querySelectorAll('button').forEach((b,i)=>{
    b.onpointerdown=e=>{e.preventDefault();b.setPointerCapture(e.pointerId);pointers.set(e.pointerId,i?1:-1);steer();};
    b.onpointerup=b.onpointercancel=b.onlostpointercapture=e=>{pointers.delete(e.pointerId);steer();};
   });
   const handleKey=e=>{
    if(!panel.open||!['ArrowLeft','ArrowRight'].includes(e.key))return;
    e.preventDefault();e.stopImmediatePropagation();
    const d=e.key==='ArrowRight'?1:-1;
    if(e.type==='keydown'&&!controls.hidden)keys.add(d);else keys.delete(d);steer();
   };
   window.addEventListener('keydown',handleKey,true);window.addEventListener('keyup',handleKey,true);
   window.addEventListener('blur',clear);document.addEventListener('visibilitychange',()=>{
    if(!document.hidden||!panel.open)return;clear();
    if(mode==='online'){leave();buttons();info.textContent='Saliste de la carrera al dejar el juego en segundo plano.';}
   });
  }
  if(panel.open)return;
  void requestRexArt();
  opening=document.activeElement;race=null;resetChase();list.replaceChildren();buttons();info.textContent='Dos vueltas. Los charcos frenan y las rampas dan impulso.';
  panel.showModal();close.focus({preventScroll:true});last=performance.now();frame=requestAnimationFrame(draw);syncTelegramBackButton();
 }
 return {open,dismiss,receive,active:()=>!!panel?.open};
})();

function handleLiveMessage(m){if(!m)return;if(m.type==='rex_rally_state'||m.type==='rex_rally_closed'){rexRallyUi.receive(m);return;}if(m.type==='country_chat_receipt'){finishCountryChat(m);return;}if(typeof m.type==='string'&&m.type.startsWith('shelter_')){handleShelterMessage(m);return;}if(m.type==='country_plaza_arrival'){handlePublicPlazaArrival(m);return;}if(m.type==='pet_daily_state'){applyOnlineDaily(m,true);return;}if(m.type==='pet_daily_unavailable'){loadOnlineDaily();return;}if(m.type==='pet_whisper'||m.type==='pet_whisper_notice'||m.type==='pet_whisper_directory'){handleWhisperMessage(m);return;}if(typeof m.type==='string'&&m.type.startsWith('pet_game_')){handlePlazaGameMessage(m);return;}if(m.type==='replaced'){liveFeed('⚠️ Esta sesión se ha cerrado porque has abierto el juego en otra ventana.');return;}if(m.type==='welcome'){liveSelf=m.self||null;Object.keys(peerSprites).forEach(removeRemotePeer);liveMapSeen.clear();livePeers={};(m.peers||[]).forEach(addRemotePeer);onlineCount();loadDinoOnlineCount(true);if(!$('#playersSocialPanel')?.hidden)renderPlazaGames();liveFeed(liveRoom===WORLD_LIVE_REQUEST?'🌐 Mundo '+activePublicWorldName()+': conectado.':'🏡 Parcela privada: conectado.');return;}if(m.type==='joined'){addRemotePeer(m.peer);if(!$('#playersSocialPanel')?.hidden)renderPlazaGames();liveFeed('🦕 '+m.peer.name+' ha entrado al mundo.');return;}if(m.type==='left'){if(isWaitingFossilInvite()&&liveGame.otherUid===m.uid){setLiveGame(null);toast('🐚 Tu compañero se ha desconectado.');}removeRemotePeer(m.uid);if(!$('#playersSocialPanel')?.hidden)renderPlazaGames();liveFeed('👋 '+(m.name||'Un jugador')+' se ha marchado.');return;}if(m.type==='move'){if(livePeers[m.uid]){livePeers[m.uid].x=Number(m.x);livePeers[m.uid].canWhisper=m.canWhisper===true;livePeers[m.uid].inShelter=m.inShelter===true;livePeers[m.uid].atOwnShelter=m.inShelter===true&&m.atOwnShelter===true;livePeers[m.uid].road=Number.isFinite(m.road)?m.road:null;livePeers[m.uid].ride=m.ride??null;livePeers[m.uid].ridePose=m.ridePose??null;noteLiveMapPeer(m.uid,m.canWhisper||Number.isFinite(m.road));}const p=peerSprites[String(m.uid)];if(p){p.targetX=livePeerSceneX(m);p.targetY=Number.isFinite(Number(m.y))?Number(m.y):GROUND_Y-42;p.facing=!!m.facing;p.state=String(m.state||'idle');p.crouching=!!m.crouching;p.sprite.setFlipX(p.facing);if(m.routeArrival===true)p.sprite.setPosition(p.targetX,p.targetY);}return;}if(m.type==='emote'){const p=peerSprites[String(m.uid)];if(p&&sceneRef){const icon={wave:'👋',dance:'💃',jump:'✨',heart:'💚',ball:'⚽',skate:'🛹',joke:'😜',prank:'🤪',challenge:'🤝',accept:'🎮',goal:'🥅'}[m.action]||'👋';p.bubble?.destroy();p.bubble=sceneRef.add.text(p.sprite.x,p.sprite.y-104,icon,{fontSize:'25px'}).setOrigin(.5).setDepth(15);sceneRef.time.delayedCall(1500,()=>{p.bubble?.destroy();p.bubble=null;});}if(m.action==='challenge'){pendingChallenge={uid:String(m.uid||''),id:String(m.challengeId||'')};$('#acceptChallenge').hidden=false;toast('🤝 '+(m.from||'Una mascota')+' te reta a jugar. ¡Acepta desde el botón!');}
 if(m.action==='accept'&&outgoingChallenge&&String(m.challengeId||'')===outgoingChallenge){outgoingChallenge=null;startCoopPlay(m.from||'Tu rival');}
 if(m.action==='goal'){showPetThought('🥅');toast('⚽ ¡Gol en el partido de mascotas!');}
 liveFeed((({ball:'⚽',skate:'🛹',joke:'😜',prank:'🤪',challenge:'🤝',accept:'🎮',goal:'🥅',dance:'💃',jump:'✨',heart:'💚',wave:'👋'})[m.action]||'🎉')+' '+(m.from||'Un jugador')+' está haciendo una actividad.');return;}if(m.type==='country_chat_recent'){mergeRecentCountryChat(m.messages);return;}if(m.type==='chat'){addChatMessage(m);if(countryChatPending&&m.uid===liveSelf&&m.text===countryChatPending.text)finishCountryChat({request:countryChatPending.id,entry:m});}}
window.dinomundoLiveHandle=handleLiveMessage;
function resetLiveRoomPresentation(keepResumableGame=false){
 if(countryChatPending)finishCountryChat({request:countryChatPending.id,notice:'Se perdió la conexión. El borrador sigue aquí.'});
 if(guestShelter)resumeGuestShelter=true;
 leaveGuestShelter('',false);ownShelterWire='';shelterPeers.clear();
 clearPublicPlazaTrip();
 for(const uid of Object.keys(peerSprites))removeRemotePeer(uid);
 livePeers={};liveMapSeen.clear();liveSelf=null;
 if(!$('#playersSocialPanel')?.hidden)renderPlazaGames();
 serverWhisperPeers=null;nextWhisperDirectory=0;
 for(const draft of privateDrafts.values())if(draft.pending&&!draft.pending.direct)privateReceipt({request:draft.pending.id,notice:'Reconectando. Tu borrador sigue aquí.'});
 if(!$('#privateChatOverlay')?.hidden)privateStatus('Reconectando…');
 closeGuestNote();lastWhisperMove=0;lastWhisperHome=null;
 if(liveGame?.local){/* Local boards do not depend on room presence. */}
 else if(keepResumableGame&&canResumeLiveGame(liveGame)){
  if(!liveGame.paused)setLiveGame({...liveGame,paused:true,remainingMs:25000,actions:[],notice:liveGame.mode==='ball'?'⚽ Reconectando a la partida…':'Reconectando a la excavación…'});
 }else setLiveGame(null);
 pendingChallenge=null;outgoingChallenge=null;
 const accept=$('#acceptChallenge');if(accept)accept.hidden=true;
 const log=$('#chatLog');log?.replaceChildren?.();countryChatLog.clear();
}
function setPlotScenePlacement(x,y,inside,sleeping=false){
 const scene=sceneRef;if(!scene||!player?.active)return;
 cancelDinoBedWalk(scene);exitParcelView(scene,false);stopToChangeRoom();setMapRoute(null);removeScooter(scene);
 homeInside=inside;isSleeping=sleeping;
 $('#game')?.classList.toggle('home-mode',inside);
 scene.homeExterior?.setVisible(!inside&&!plotReturn);scene.homeInterior?.setVisible(inside);
 if(inside||plotReturn)scene.homeDoorHit?.disableInteractive();else scene.homeDoorHit?.setInteractive({useHandCursor:true});
 closeRoomDecor();
 player.setPosition(x,y);player.body?.reset(x,y);player.body?.setAllowGravity(!inside);
 player.setVelocity(0,0);player.setAcceleration(0,0);player.setBounce(0);player.setDragX(1050);
 player.clearTint();player.setAngle(0);scene.wasGrounded=false;
 $('#rest').textContent=sleeping?'☀️ Despertar':'🌙 Dormir';
 scene.renderHomeDecor?.();
 if(inside)fitShelterCamera(scene);else followDinoOutdoors(scene);
 if(!inside)scene.cameras.main.centerOn(x,outdoorLaneCameraCenter(scene,scene.cameras.main.zoom));
 updateHomeDecorUI();updateShelterButton(x);syncTelegramBackButton();
}
function arriveInPlot(roomName){
 if(!player?.active||!sceneRef)return;
 if(plotReturn?.room===roomName){renderPrivatePlotScene(sceneRef,roomName);return;}
 if(!plotReturn)plotReturn={placement:dinoPlacementSnapshot(),x:player.x,y:player.y,facing:player.flipX,room:roomName};
 plotReturn.room=roomName;
 setPlotScenePlacement(DINO_PLOT_SPAWN_X,OUTDOOR_SPAWN_Y,false);renderPrivatePlotScene(sceneRef,roomName);
}
function returnFromPlot(){
 clearPrivatePlotScene(sceneRef);
 if(!plotReturn)return;
 const {placement,x,y,facing}=plotReturn;plotReturn=null;
 ({placeChangedAt,insideWorldX,homeReturnX}=placement);savedWorldX=placement.worldX;
 setPlotScenePlacement(x,y,placement.homeInside,placement.isSleeping);
 player?.setFlipX(facing);
 refreshMood();saveProgress();
}
async function connectLive(roomName=WORLD_LIVE_REQUEST,force=false){
 const tg=window.Telegram?.WebApp;
 if(!capuOnlineAccount()){onlineCount();liveFeed('🌐 Abre desde Telegram para jugar online.');return;}
 if(!onlineRegistered||hiddenAt||liveReplaced)return;
 if(!force&&liveRoom===roomName&&(liveConnectingRoom===roomName||liveSocket?.readyState<2))return;
 const previous=liveRoom,attempt=++liveAttempt;
 const paidEntry=roomName===WORLD_LIVE_REQUEST?liveMeetVisit?.entry:roomName.startsWith('plot:')&&roomName!=='plot:mine'?liveEntryId:null;
 dinoLinkProblem='';liveConnectingRoom=roomName;liveRoom=roomName;
 if(previous!==roomName||force){
  clearPrivatePlotScene(sceneRef);
  if(roomName===WORLD_LIVE_REQUEST)returnFromPlot();
  resetLiveRoomPresentation();
  if(roomName===WORLD_LIVE_REQUEST||roomName==='plot:mine'){liveEntryId=null;livePlotLabel='';}
 }
 const old=liveSocket;liveSocket=null;
 renderPlotVisitTools();syncTelegramBackButton();
 if(old?.readyState<2){try{old.close(1000,'Cambio de sala');}catch(_){}}
 if(liveRetry)clearTimeout(liveRetry);liveRetry=null;
 onlineCount();updatePublicWorldBadge();
 const retry=ms=>{
  if(attempt!==liveAttempt||hiddenAt)return;
  if(liveRetry)clearTimeout(liveRetry);
  liveRetry=setTimeout(()=>{if(attempt===liveAttempt)connectLive(roomName);},ms);
 };
 try{
  const res=await fetch('/api/live-ticket',{method:'POST',headers:apiHeaders(),signal:globalThis.AbortSignal?.timeout?.(8500),body:JSON.stringify({room:roomName,entry_id:paidEntry,visit_ack:1,world_invite:roomName===WORLD_LIVE_REQUEST?worldMeetInvite:null,live_visit:roomName===WORLD_LIVE_REQUEST?liveMeetVisit?.target:null,visit_price:roomName===WORLD_LIVE_REQUEST?liveMeetVisit?.price:null})});
  if(!res.ok){const err=await res.json().catch(()=>({}));const failure=Error(err.error||'No se pudo validar la sesión');failure.noRetry=res.status<500&&res.status!==408&&res.status!==429;failure.inviteExpired=err.code==='world_invite_expired';failure.auth=res.status===401;failure.visitRejected=err.code==='live_visit_unavailable';throw failure;}
  const data=await res.json();
  if(attempt!==liveAttempt||hiddenAt)return;
  if(data.wallet){walletBalance=data.wallet;walletFresh=true;loadWallet();}
  if(roomName===WORLD_LIVE_REQUEST){
   const next=/^[A-Z]{2}$/.test(data.worldCountry??'')?data.worldCountry:null;
   if(hasPublicWorld&&publicWorldCountry!==next)resetLiveRoomPresentation();
   hasPublicWorld=data.worldCountry!==undefined;publicWorldCountry=next;updatePublicWorldBadge();if(festivalCalendar&&festivalCalendar.country!==next)loadFestivalCalendar(true);
  }
  const proto=location.protocol==='https:'?'wss:':'ws:';
  const socket=new WebSocket(proto+'//'+location.host+'/api/live?ticket='+encodeURIComponent(data.ticket));
  liveSocket=socket;
  const welcomeDeadline=setTimeout(()=>{
   if(attempt!==liveAttempt||liveSocket!==socket||liveRosterReady())return;
   dinoLinkProblem='retry';
   try{socket.close(4008,'Sin confirmación de plaza');}catch(_){}
  },9000);
  socket.onopen=()=>{
   if(attempt!==liveAttempt||liveSocket!==socket||hiddenAt){socket.close();return;}
   lastNetX=-1;lastNetY=-1;lastNetState='';lastNetFacing=null;lastNetCrouching=null;
   onlineCount();
  };
  socket.onmessage=e=>{if(attempt===liveAttempt&&liveSocket===socket&&!hiddenAt){try{
   const data=JSON.parse(e.data);
   socket.capeHeartbeatSeen=Date.now();
   if(data.type==='presence_pong')return;
   if(data.type==='plot_visit_ready'){
    if(paidEntry&&data.entry===paidEntry&&player?.active&&sceneRef)socket.send(JSON.stringify({type:'plot_visit_enter',entry:paidEntry}));
    return;
   }
   if(data.type==='plot_visit_denied'){
    toast(typeof data.message==='string'?data.message:'No pude abrir la visita.');
    if(!data.retry){if(liveMeetVisit?.terrain)returnConnectedLand();else if(liveMeetVisit)returnFromLiveMeet();else connectLive(WORLD_LIVE_REQUEST,true);}
    return;
   }
   if(data.type==='welcome'&&data.self){
    clearTimeout(welcomeDeadline);dinoLinkProblem='';
    if(roomName.startsWith('plot:'))arriveInPlot(roomName);
   }
   handleLiveMessage(data);if(data.type==='welcome'&&data.self){
    applyDinoMeetSpot(data);
    if(Object.hasOwn(data,'resumableGameId')||Object.hasOwn(data,'fossilGameId')||Object.hasOwn(data,'ballGameId')){
     const recovered=data.resumableGameId??data.fossilGameId??data.ballGameId??null;
     if(cancelGameOnReconnect&&recovered===cancelGameOnReconnect){
      sendPlazaGame({type:'pet_game_cancel',id:cancelGameOnReconnect});
     }else cancelGameOnReconnect=null;
     if(canResumeLiveGame(liveGame)&&recovered!==liveGame.id)setLiveGame(null);
    }
    renderPlotVisitTools();syncTelegramBackButton();updatePublicWorldBadge();loadCareRequests();loadWallet();refreshPrivateInbox();loadPlotInbox();
    if(roomName===WORLD_LIVE_REQUEST){lastDailyZone=null;loadOnlineDaily();}
    if(publicPlazaRetry&&roomName===WORLD_LIVE_REQUEST&&!liveMeetVisit){
     const fallback=publicPlazaRetry;publicPlazaRetry=null;
     if(Date.now()<=fallback.expires){requestedPublicEntry=true;completePublicWorldEntry(true);}
    }
    completePublicWorldEntry();if(plazaOpen){countryChatStatus('');syncCountryChatSend();requestCountryChatHistory();}if(!$('#privateChatOverlay')?.hidden){privateStatus('');nextWhisperDirectory=0;syncWhisperTargets(true);}if(bootToPrivateChat){bootToPrivateChat=false;openPrivateChat();}}
  }catch(_){}}};
  socket.onclose=event=>{
   clearTimeout(welcomeDeadline);
   if(attempt!==liveAttempt||liveSocket!==socket)return;
   liveReplaced=event.code===4001;dinoLinkProblem=liveReplaced?'replaced':'retry';
   liveSocket=null;resetLiveRoomPresentation(!liveReplaced&&event.code!==4003&&event.code!==4004);syncCountryChatSend();onlineCount();renderPlotVisitTools();
   if(liveReplaced){liveFeed('⚠️ Esta cuenta ya está abierta en otra sesión.');return;}
   if(hiddenAt)return;
   if(event.code===4004&&paidEntry){if(liveMeetVisit?.terrain)returnConnectedLand();else if(liveMeetVisit)returnFromLiveMeet();else connectLive(WORLD_LIVE_REQUEST,true);return;}
   if(event.code===4003&&roomName.startsWith('plot:')){toast('🔒 Esa Tierra ha cambiado sus permisos. Volviendo a la plaza.');connectLive(WORLD_LIVE_REQUEST);return;}
   liveFeed('🔄 Reconectando…');retry(3000);
  };
  socket.onerror=()=>{try{socket.close();}catch(_){}};
 }catch(e){if(attempt===liveAttempt){if(e.visitRejected){toast(e.message);if(liveMeetVisit?.terrain)returnConnectedLand();else returnFromLiveMeet();return;}if(e.inviteExpired){worldMeetInvite=null;toast('Esa invitación caducó. Volviendo a tu mundo.');setTimeout(()=>{if(attempt===liveAttempt)connectLive(WORLD_LIVE_REQUEST,true);},0);return;}dinoLinkProblem=e.auth?'session':'retry';liveFeed('🌐 '+e.message);if(roomName.startsWith('plot:')){toast(e.message);if(e.noRetry)setTimeout(()=>{if(attempt===liveAttempt)connectLive(WORLD_LIVE_REQUEST);},0);}if(!e.noRetry)retry(4500);}}
 finally{if(attempt===liveAttempt){liveConnectingRoom=null;onlineCount();}}
}


function mountDinoSharedPlaza(scene){
 const left=SHARED_PLAZA_LEFT,right=SHARED_PLAZA_RIGHT,mid=SHARED_PLAZA_MID,y=GROUND_Y;
 const g=scene.add.graphics().setName('shared-country-plaza').setDepth(1.37);
 scene.add.zone(mid,y-42,148,65).setDepth(1.38).setInteractive({useHandCursor:true}).on('pointerdown',(_ptr,_x,_y,event)=>{
  if(!homeInside&&!plotReturn&&player?.active&&onSharedPlaza(player.x)){event?.stopPropagation?.();performAction('drink');}
 });
 g.fillStyle(0x456938,.33);g.fillEllipse(mid,y-5,840,70);
 g.fillStyle(0xbb9866);g.fillEllipse(mid,y-3,805,54);
 g.fillStyle(0xdac08b);g.fillEllipse(mid,y-7,772,42);
 g.lineStyle(2,0xf5dfaa,.7);g.strokeEllipse(mid,y-8,705,30);
 for(let i=0;i<53;i++){
  const px=left+35+i*14,edge=Math.sin(Math.PI*(px-left)/(right-left));
  if(edge<.18)continue;
  const py=y+10+edge*9;g.fillStyle(i%2?0xa4896a:0xc2a77e,.95);g.fillRoundedRect(px,py,12,5,2);
 }
 for(const x of [left+68,mid-114,mid+114,right-68]){
  g.fillStyle(0x455b3b,.3);g.fillEllipse(x,y-4,38,10);
  g.fillStyle(0x6a543e);g.fillRoundedRect(x-4,y-87,8,83,4);
  g.fillStyle(0xc69e67);g.fillRoundedRect(x-2,y-87,4,79,2);
  g.fillStyle(0xfece72);g.fillCircle(x,y-89,7);
  const c=x<mid?0x367863:0x426e85;
  g.fillStyle(c);g.fillRoundedRect(x+4,y-78,34,25,4);g.fillTriangle(x+30,y-78,x+48,y-65,x+30,y-53);
  g.fillStyle(0xffedb5);g.fillCircle(x+19,y-65,4);
 }
 for(const x of [mid-237,mid+232]){
  g.fillStyle(0x374b35,.24);g.fillEllipse(x,y-9,105,14);
  g.fillStyle(0x725743);g.fillRoundedRect(x-39,y-31,7,25,3);g.fillRoundedRect(x+32,y-31,7,25,3);
  g.fillStyle(0x9c6d46);g.fillRoundedRect(x-47,y-41,94,15,4);
  g.fillStyle(0xd5a371);g.fillRoundedRect(x-47,y-29,94,7,3);
  g.lineStyle(2,0xeac498,.7);g.lineBetween(x-38,y-37,x+39,y-37);
 }
 g.fillStyle(0x455c54,.3);g.fillEllipse(mid,y-10,171,29);
 g.fillStyle(0x798c79);g.fillEllipse(mid,y-22,149,39);
 g.fillStyle(0xadc4a6);g.fillEllipse(mid,y-29,149,34);
 g.fillStyle(0x4b9e9c);g.fillEllipse(mid,y-29,125,23);
 g.lineStyle(2,0xcbf0d7,.85);g.strokeEllipse(mid,y-29,117,18);
 g.fillStyle(0x96a991);g.fillRoundedRect(mid-9,y-56,18,26,6);
 g.fillStyle(0xcad3b1);g.fillEllipse(mid,y-54,40,11);
 for(let i=0;i<3;i++){g.lineStyle(2,0xa9dfe1,.82);g.beginPath();g.moveTo(mid,y-66-i*2);g.lineTo(mid-12-i*5,y-47);g.strokePath();g.beginPath();g.moveTo(mid,y-66-i*2);g.lineTo(mid+12+i*5,y-47);g.strokePath();}
}
function paintButterflies(scene){
 const palettes=[['#edb68d','#a85854','#583a3c'],['#b6dacf','#559d9d','#374d56'],['#f5cb86','#b97855','#64444d'],['#d7b7da','#9a739f','#494357']];
 palettes.forEach(([light,mid,ink],i)=>{
  const tex=scene.textures.createCanvas('trail-butterfly-'+i,176,34),c=tex.getContext();
  for(let f=0;f<4;f++){
   c.save();c.translate(f*44+22,16);
   const widths=[.38,.73,1,.75],w=widths[f];
   for(const side of [-1,1]){
    c.save();c.scale(side*w,1);
    const g=c.createLinearGradient(2,-10,19,11);g.addColorStop(0,ink);g.addColorStop(.47,mid);g.addColorStop(1,light);
    c.fillStyle=g;c.strokeStyle=ink;c.lineWidth=.85;c.beginPath();c.moveTo(1,4);c.bezierCurveTo(7,-14,19,-15,19,-8);c.bezierCurveTo(20,-3,14,0,11,1);c.bezierCurveTo(20,5,14,13,9,13);c.bezierCurveTo(6,13,4,9,1,4);c.closePath();c.fill();c.stroke();
    c.strokeStyle=light+'aa';c.lineWidth=.65;c.beginPath();c.moveTo(3,3);c.quadraticCurveTo(7,-4,15,-9);c.moveTo(4,4);c.quadraticCurveTo(9,4,13,8);c.stroke();
    c.fillStyle=light;c.beginPath();c.ellipse(14,-6,2.2,1.2,-.6,0,Math.PI*2);c.ellipse(11,7,1.5,1.1,.4,0,Math.PI*2);c.fill();c.restore();
   }
   c.fillStyle=ink;c.beginPath();c.ellipse(0,1.5,1.7,7,.1,0,Math.PI*2);c.fill();c.strokeStyle=ink;c.lineWidth=.8;
   c.beginPath();c.moveTo(0,-4);c.quadraticCurveTo(-1,-9,-5,-11);c.moveTo(1,-4);c.quadraticCurveTo(2,-9,5,-11);c.stroke();
   c.restore();tex.add(f,0,f*44,0,44,34);
  }
  tex.refresh();
 });
}
class ValleyScene extends Phaser.Scene {
 constructor(){super('valley');}
 createPickupSpark(x,y,tint){for(let i=0;i<10;i++){const dot=this.add.circle(x,y,3+Math.random()*3,tint,.95).setDepth(14);const angle=Math.PI*2*i/10,dist=24+Math.random()*26;this.tweens.add({targets:dot,x:x+Math.cos(angle)*dist,y:y+Math.sin(angle)*dist,alpha:0,scale:.1,duration:420+Math.random()*180,onComplete:()=>dot.destroy()});}}
 createButterflies(){
  paintButterflies(this);this.butterflies=[];
  for(let i=0;i<12;i++){
   const base=315+i*1080+(i%3)*110,x=base>LAVA_MOUTH_X&&base<LAVA_EXIT_X?LAVA_MOUTH_X-110:base,y=GROUND_Y-112+(i%4)*11;
   const obj=this.add.image(x,y,'trail-butterfly-'+(i%4),0).setDepth(4.5).setScale(.77+(i%3)*.10);
   this.butterflies.push({obj,baseX:x,baseY:y,phase:i*1.7,active:true});
  }
 }
 updateButterflies(time,blocked=false){
  const canHunt=!blocked&&!homeInside&&!plotReturn&&!neighborhood&&!isSleeping&&!this.scooter&&this.mapRoute==null&&player?.active&&!this.bedWalk&&Date.now()>=(this.careBeatUntil??0);
  let hop=false;this.butterflyInSight=false;
  if(!canHunt||time>(this.huntUntil??0))this.butterflyTarget=null;
  for(const b of this.butterflies??[]){
   const visible=!homeInside&&!plotReturn&&b.active&&Math.abs(b.baseX-player.x)<960;
   if(b.obj.visible!==visible)b.obj.setVisible(visible);
   if(!visible)continue;
   const x=b.baseX+Math.sin(time/1050+b.phase)*29,y=b.baseY+Math.sin(time/510+b.phase)*12;
   b.obj.setPosition(x,y+worldPetLane(x));const frame=Math.floor(time/74+b.phase)%4;if(b.obj.frame.name!==frame)b.obj.setFrame(frame);
   if(!canHunt)continue;
   const dx=x-player.x,dy=y-(player.y-28);
   if(Math.abs(dx)>55&&Math.abs(dx)<165&&dy< -12&&dy> -100&&(player.flipX?dx<0:dx>0))this.butterflyInSight=true;
   if(!this.butterflyTarget&&player.body?.blocked.down&&Math.abs(dx)<87&&Math.abs(dy)<85&&time>=(this.nextButterflyJumpAt??0)){
    this.butterflyTarget=b;this.huntUntil=time+720;this.huntStarted=time;this.nextButterflyJumpAt=time+1350;hop=true;
    if(!steeringDirection()&&!cursors?.left.isDown&&!cursors?.right.isDown&&!keys?.A.isDown&&!keys?.D.isDown){
     player.setFlipX(dx<0);
     if(Math.abs(dx)>24){autoWalkDirection=Math.sign(dx);autoWalkUntil=time+340;}
    }
    continue;
   }
   if(this.butterflyTarget!==b||time-this.huntStarted<60||Math.abs(dx)>77||Math.abs(dy)>58)continue;
   this.butterflyTarget=null;this.butterflyBiteUntil=time+280;b.active=false;b.obj.setVisible(false);
   playDinoSound('gulp');
   meters.hunger=Math.min(100,meters.hunger+18);meters.happiness=Math.min(100,meters.happiness+7);
   this.createPickupSpark(x,y+worldPetLane(x),0xecc793);toast('🦋 '+petName+' ha atrapado una mariposa.');
   updateHud();saveProgress();
   this.time.delayedCall(9500,()=>{if(!b.obj?.active)return;b.phase+=2.6;b.active=true;});
  }
  return hop;
 }
 create(){
  if(this._dinomundoCreated)return;this._dinomundoCreated=true;
  sceneRef=this; this.physics.world.setBounds(-ROAD_WORLD_LIMIT,0,WORLD_W+2*ROAD_WORLD_LIMIT,GROUND_Y+180);
  // Prepare the ball before any gameplay frame or graphics context is in use.
  ensureSoccerBallTexture(this);
  paintDinoWorld(this);
  mountDinoSharedPlaza(this);
  refreshSceneShelter(this);
  roadLimitBounds(this);
  this.skyTile=this.textures.createCanvas('dm-camera-sky',4,256);
  this.skyBackdrop=this.add.image(0,0,'dm-camera-sky').setOrigin(.5).setScrollFactor(0).setDepth(-11);
  syncGameSky(this);

  this.localSun=this.add.container(12600,70).setScrollFactor(1).setDepth(-4);this.localSun.add([this.add.circle(0,0,24,0xffe58b),this.add.circle(0,0,38,0xffe58b,.18)]);
  this.localMoon=this.add.container(12600,70).setScrollFactor(1).setDepth(-4);this.localMoon.add([this.add.circle(0,0,22,0xe5edff),this.add.circle(8,-7,19,0x17284d)]);
  this.weatherClouds=[];this.weatherCloudTweens=[];
  for(let i=0;i<18;i++){const x=170+i*760,y=80+(i%3)*34,cloud=this.add.container(x,y).setDepth(-5).setScrollFactor(.72,1);cloud.add([this.add.ellipse(0,0,96,28,0xffffff,.48),this.add.ellipse(-23,-8,48,31,0xffffff,.48),this.add.ellipse(18,-10,54,34,0xffffff,.48)]);this.weatherClouds.push(cloud);this.weatherCloudTweens.push(this.tweens.add({targets:cloud,x:x+260,duration:22000+(i%5)*5000,yoyo:true,repeat:-1,ease:'Sine.easeInOut'}));}
  this.weatherRain=[];for(let i=0;i<70;i++){const drop=this.add.line(0,0,0,0,0,15,0x9edbff,.72).setLineWidth(1.6).setScrollFactor(0).setDepth(19);drop.setVisible(false);this.weatherRain.push(drop);}
  this.weatherWind=[];for(let i=0;i<8;i++){const gust=this.add.line(0,0,0,0,22,0,0xe9f7ff,.22).setLineWidth(2).setScrollFactor(0).setDepth(18);gust.setVisible(false);this.weatherWind.push(gust);}

  this.add.circle(12600,70,45,0xfff4c7,.12).setDepth(-9).setScrollFactor(.2,1);
  const night=this.add.rectangle(-ROAD_WORLD_LIMIT,0,WORLD_W+2*ROAD_WORLD_LIMIT,GROUND_Y+30,0x111d42,0).setOrigin(0).setDepth(1.7);this.nightOverlay=night;this.stars=[];this.weatherStarTweens=[];for(let i=0;i<46;i++){const star=this.add.circle((i*307)%WORLD_W,22+(i*53)%220,1+(i%2),0xffffff,.8).setDepth(1.75);this.stars.push(star);this.weatherStarTweens.push(this.tweens.add({targets:star,alpha:.15,duration:700+(i%6)*180,yoyo:true,repeat:-1,delay:i*40}));}
  mountDinoParallax(this);
  mountVolcanicWildlife(this);
  mountLavaTrail(this);
  mountBrachiosaurHerd(this);
  mountLakeStoneBanks(this);
  mountPteroTrail(this);
  mountHomeTree(this);
  mountMudTrail(this);
  mountGardenNook(this);
  mountFossilGround(this);
  mountCaveMemoryCrystals(this);
  mountForestFireflyTap(this);
  mountNearbyInteractionHint(this);


  // Casa permanente del jugador y habitación interior transitable.
  const home=this.add.container(1600,GROUND_Y-4).setDepth(2);this.homeExterior=home;
   const room=this.add.container(1600,GROUND_Y-155).setDepth(2.35);this.roomWall=this.add.image(0,0,'dm-active-wall').setOrigin(.5,0);this.roomFloor=this.add.image(0,0,'dm-active-floor').setOrigin(.5,0);room.add([this.roomWall,this.roomFloor]);room.setVisible(false);this.homeInterior=room;
   this.bedtimeShade=this.add.graphics().setName('bedtime-shade').setAlpha(.72).setVisible(false).setDepth(DINO_FRONT_DEPTH-.12);
   const bed=this.add.container(180,105);bed.add(this.add.image(0,-6,'dm-bed'));this.bedBlanket=this.add.graphics();bed.add(this.bedBlanket);bed.setDepth(1.5);room.add(bed);
   const bowl=this.add.container(HOME_BOWL_X-1600,119);this.bowlCeramic=this.add.ellipse(0,5,72,30,0x35687c).setStrokeStyle(3,0x244d62);bowl.add([this.bowlCeramic,this.add.ellipse(0,-2,67,22,0x83d8ed).setStrokeStyle(3,0xc0eaf4),this.add.ellipse(-10,-5,24,4,0xe2fcff,.85)]);room.add(bowl);
   this.bowlTouch=this.add.zone(HOME_BOWL_X,GROUND_Y-34,64,28).setDepth(2.7).setInteractive({useHandCursor:true});
   this.bowlTouch.input.enabled=homeInside;
   this.bowlTouch.on('pointerdown',(_ptr,_x,_y,event)=>{if(homeInside&&!decorMode()){event?.stopPropagation?.();performAction('drink');}});
   const litter=this.add.container(LITTER_X-1600,116);this.fixedRoomItems={bed,bowl,litter};this.litterTrayArt=this.add.image(0,0,'dm-litter');litter.add(this.litterTrayArt);
   this.litterWaste=[[-25,-5,.88],[7,-9,.82],[29,-3,.82],[-8,4,1],[19,5,.95]].map(([x,y,scale],i)=>{
    const waste=this.add.image(x,y,'dm-litter-poop').setScale(scale).setVisible(i<poopCount);litter.add(waste);return waste;
   });
   litter.setSize(106,56).setInteractive({useHandCursor:true}).on('pointerdown',(_ptr,_x,_y,event)=>{event?.stopPropagation?.();if(homeInside&&!decorMode())cleanHouse();});room.add(litter);
  home.add([this.add.ellipse(0,2,300,28,0x263e2d,.24),this.add.image(0,-114,'dm-active-shelter')]);
  this.homeDoorHit=this.add.zone(HOME_DOOR_X,GROUND_Y-56,102,102).setDepth(4.1).setInteractive({useHandCursor:true});
  if(homeInside)this.homeDoorHit.disableInteractive();
  this.homeDoorHit.on('pointerdown',(_ptr,_x,_y,event)=>event?.stopPropagation?.());
  this.homeDoorHit.on('pointerup',(_ptr,_x,_y,event)=>{event?.stopPropagation?.();if(!homeInside&&(!neighborhood||this.parcelView)){if(activeConnectedLand()||this.parcelView)useHomeButton();else if(nearHomeDoor(player?.x))enterHome();else visitHomeDoor();}});
  this.add.image(13520,GROUND_Y-125,'dm-overlook').setDisplaySize(1160,290).setDepth(-2);
  makeWorldTextures(this);this.createButterflies();
  const ground=this.physics.add.staticGroup();
  const segments=[[0,3920],[4310,WORLD_W]];
  segments.forEach(([a,b])=>{const w=b-a,cx=(a+b)/2;
   mountDinoTerrain(this,a,b);
   const soil=this.add.rectangle(cx,GROUND_Y+50,w,100,0x76513b,0).setOrigin(.5).setDepth(0);
   this.physics.add.existing(soil,true);soil.body.setSize(w,100);ground.add(soil);
  });
  // Each walk is part of the same physics world; join the ground at the same height.
  for(const [a,b] of [[-ROAD_WORLD_LIMIT,0],[WORLD_W,WORLD_W+ROAD_WORLD_LIMIT]]){
   const w=b-a,soil=this.add.rectangle((a+b)/2,GROUND_Y+50,w,100,0x76513b,0);
   this.physics.add.existing(soil,true);ground.add(soil);
  }
  // River bed and walkable stepping stones: the ground is genuinely interrupted.
  this.add.tileSprite(4115,GROUND_Y+114,390,228,'river-texture').setOrigin(.5).setDepth(-1);
  this.riverSurface=this.add.tileSprite(4115,RIVER_WATER_Y,390,18,'river-surface').setOrigin(.5).setDepth(0);
  [3990,4080,4170,4260].forEach((x,i)=>{const stone=this.add.ellipse(x,GROUND_Y+2-(i%2)*8,66,22,0x8e9b91).setStrokeStyle(3,0x687a72);this.physics.add.existing(stone,true);stone.body.setSize(62,18);ground.add(stone);});

  for(let i=0;i<166;i++){const tx=70+i*84;if(onSharedPlaza(tx)||(tx>1350&&tx<1850)||((tx<2400||tx>2700&&tx<4350)&&i%4===0)||(tx>9500&&i%3===0))continue;if((tx<3900||tx>4320)&&!(tx>8200&&tx<9500)&&!(tx>10625&&tx<11815)&&!(tx>11800&&tx<12900)&&!(tx>13300&&tx<14000)){const s=.55+(i%5)*.12;makeTree(this,tx,GROUND_Y-18-(i%3)*3,s);if(i%2===0)makeBush(this,tx+42,GROUND_Y-14,.62+(i%3)*.14);}}
  // Acantilados del Cañón Rojo y entrada de las Grutas Cristalinas.
  this.add.image(8670,GROUND_Y-60,'dm-canyon').setDisplaySize(1250,322).setDepth(-3);
  this.add.image(12420,GROUND_Y-55,'dm-cave').setDepth(-2);
  // Hierba, flores y piedras pequeñas distribuidas por el camino.
  mountGroundTufts(this);

  // Lago de los Juncos: cubeta hundida bajo la superficie del terreno.
  const lakeX=LAKE_X,lakeY=LAKE_FORD_Y;
  this.add.image(lakeX,lakeY,'dm-lake').setDepth(1.31);
  this.lakeFront=this.add.image(lakeX,LAKE_SURFACE_Y,'dm-lake-wade').setOrigin(.5,0).setDepth(DINO_FRONT_DEPTH+.14);
  for(let i=0;i<13;i++){const rx=lakeX-250+(i*43)%500,ry=lakeY+3+(i%4)*13;const ripple=this.add.ellipse(rx,ry,25+(i%3)*8,4,0xd9ffff,.52).setDepth(1.35);this.tweens.add({targets:ripple,scaleX:1.9,alpha:0,duration:1900+(i%4)*260,repeat:-1,delay:i*105});}
  for(const side of [-1,1])for(let i=0;i<9;i++){const rx=lakeX+side*(285+i%3*13),ry=GROUND_Y-5-(i%3)*5;const reeds=this.add.graphics().setDepth(1.7);reeds.lineStyle(3,0x3c7547,.95);reeds.beginPath();reeds.moveTo(rx,ry+18);reeds.lineTo(rx+side*(i%2?7:-5),ry-13-(i%4)*5);reeds.strokePath();reeds.fillStyle(i%2?0xb7a65a:0x8eaa55,1);reeds.fillEllipse(rx+side*2,ry-14,7,12);}
  this.lake=this.add.zone(lakeX,GROUND_Y-8,610,100);this.physics.world.enable(this.lake);this.lake.body.setAllowGravity(false);this.lake.body.setImmovable(true);
  // River: visible water with a shallow bank and a trigger zone.
  for(let i=0;i<12;i++){const ripple=this.add.ellipse(3940+i*30,GROUND_Y+15+(i%3)*5,34,7,0xd7ffff,.75).setDepth(1);this.tweens.add({targets:ripple,scaleX:1.8,alpha:0,duration:1800+(i%4)*250,repeat:-1,delay:i*120});}for(const x of [3932,4300]){const reeds=this.add.graphics().setDepth(1.05);reeds.lineStyle(3,0x3c7b4d,.9);for(let i=0;i<5;i++){reeds.beginPath();reeds.moveTo(x+i*5,GROUND_Y+7);reeds.lineTo(x-4+i*8,GROUND_Y-18-(i%3)*7);reeds.strokePath();}}this.river=this.add.zone(4115,GROUND_Y-22,390,90);this.physics.world.enable(this.river);this.river.body.setAllowGravity(false);this.river.body.setImmovable(true);
  makeDinoTexture(this); makeAppleTexture(this);makeGemTexture(this);
  lastAgeStage=ageInfo().stage;player=this.physics.add.sprite(homeInside?1600:outdoorSpawnX(savedWorldX),OUTDOOR_SPAWN_Y,'dino',0).setDepth(DINO_FRONT_DEPTH).setScale(1.05*ageInfo().scale);enableRoadPetRendering(player);player.anims.play('dino-idle');if(homeInside){const resumeX=isSleeping?roomFixedX('bed'):ROOM_PICTURE.cx;player.setPosition(resumeX,GROUND_Y-62);player.body?.reset(resumeX,GROUND_Y-62);player.body?.setAllowGravity(false);player.body?.setVelocity(0,0);this.homeExterior?.setVisible(false);this.homeInterior?.setVisible(true);document.querySelector('#game')?.classList.add('home-mode');if(isSleeping){player.anims.play('dino-sleep',true);player.setTint(0xb7c9bd);player.setAngle(0);}const rest=$('#rest');if(rest)rest.textContent=isSleeping?'☀️ Despertar':'🌙 Dormir';const home=$('#home');if(home){home.textContent='🚪 Salir';home.classList.add('home-active');}this.renderHomeDecor?.();updateHomeDecorUI();}
  mountFestiveDecor(this);
  player.setCollideWorldBounds(true);player.setBounce(0);player.setDragX(1050);player.setMaxVelocity(310,900);// The collider's sole must line up with the painted feet (frame y=132).
  player.body.setSize(55,58).setOffset(52,74);
  this.rexGroundShadow=this.add.ellipse(player.x,GROUND_Y,54,10,0x243b35,.24).setDepth(1.38);this.wasGrounded=true;this.lastFootstep=0;this.lastOnGround=-Infinity;this.landingAt=-Infinity;this.jumpBufferedUntil=-Infinity;
  this.valleyFloorCollider=this.physics.add.collider(player,ground);
  if(homeInside){fitShelterCamera(this);placeDinoAtRoomCenter(this);}else followDinoOutdoors(this);updateShelterButton(player.x);
  apples=this.physics.add.staticGroup();
  for(let i=0;i<100;i++){const x=260+i*128+(i%3)*17;if(x>3900&&x<4320)continue;const a=apples.create(x,GROUND_Y-13,'apple').setDepth(1.74);enableRoadPetRendering(a,sprite=>homeInside||plotReturn?0:worldPetLane(sprite.x));a.refreshBody();}
  this.physics.add.overlap(player,apples,(p,a)=>{if(plotReturn||homeInside||neighborhood||isSleeping||Number.isFinite(this.quietLandingX))return;a.destroy();score++;if(!capuOnlineAccount())inventory++;earnWallet('apples','apple:'+Math.round(a.x));meters.happiness=Math.min(100,meters.happiness+2);progressDaily('apples',{apple:Math.round(a.x)});this.createPickupSpark(a.x,a.y+worldPetLane(a.x),0xffd76b);playDinoSound('fruitPick');toast(pickupPending.has('apple:'+Math.round(a.x))?'🍏 Manzana recogida. Sincronizando mochila…':'🍏 Manzana guardada.');updateHud();saveProgress();});const gemsGroup=this.physics.add.staticGroup();
  const soloCrystals=!capuOnlineAccount();
  DINO_CRYSTAL_X.forEach(x=>{
   if(soloCrystals&&soloCrystalPickups.has(x))return;
   const gem=gemsGroup.create(x,GROUND_Y-15,'gem').setScale(1).setDepth(1.74);enableRoadPetRendering(gem,sprite=>homeInside||plotReturn?0:worldPetLane(sprite.x));gem.refreshBody();
  });
  this.physics.add.overlap(player,gemsGroup,(p,g)=>{
   if(Number.isFinite(this.quietLandingX)||plotReturn||homeInside||neighborhood||isSleeping)return;
   const gx=g.x,gy=g.y;g.destroy();
   if(soloCrystals){
    if(soloCrystalPickups.has(gx))return;
    soloCrystalPickups.add(gx);gems++;
   }
   earnWallet('diamonds','gem:'+gx);meters.happiness=Math.min(100,meters.happiness+5);this.createPickupSpark(gx,gy+worldPetLane(gx),0x6fffe0);playDinoSound('gemPick');toast('💎 ¡Cristal raro encontrado!');updateHud();saveProgress();
  });
  npcs=[];npcSpeechAt=-Infinity;lastNearbyNpc='';
  installNpcArt(this);
  NEIGHBORS.forEach((profile,i)=>{
   const {name,home,color,accent}=profile,key='npc-'+name.toLowerCase();
   const useAtlas=npcArtKey(this,profile.art);
   if(!useAtlas){
    if(profile.shape)makeNewNeighborTexture(this,key,profile);
    else makeNpcTexture(this,key,color,accent);
   }
   const texture=useAtlas??key;
   const npc=this.physics.add.sprite(home,GROUND_Y-48-NPC_REAR_LANE,texture,0).setDepth(4).setScale(1.02);
   npc.setCollideWorldBounds(true);npc.body.setAllowGravity(false);npc.body.setImmovable(true);npc.body.setSize(48,64).setOffset(useAtlas?40:27,useAtlas?39:25);
   npc.anims.play(texture+'-idle');
   npcs.push({...profile,x:home,key:texture,obj:npc,sharedGame:dinoNeighborMemory[name]??null,energy:.67+(i%3)*.10,thirst:.31+(i%3)*.14,hunger:.21+(i%4)*.105,
    intent:'idle',arrived:true,target:home,lastThink:0,nextThink:0,replanAt:2500+i*430,canSpeak:0,canApproach:0,talkUntil:0,encounters:0,shadow:this.add.ellipse(home,GROUND_Y+1-NPC_REAR_LANE,60,10,0x243b35,.23).setDepth(1.38)});
  });
  cursors=this.input.keyboard.createCursorKeys();keys=this.input.keyboard.addKeys('A,D');
  this.input.on('pointerdown',(pointer)=>{
   if(decorMode()||isTttBoardOpen())return;
   if(pointer.y>this.scale.height-12)return;
   const at=this.cameras.main.getWorldPoint(pointer.x,pointer.y);
   if(!homeInside&&Math.abs(at.x-HOME_DOOR_X)<51&&Math.abs(at.y-(GROUND_Y-56))<51)return;
   if(this.petTouch)return;
   if(dinoCanStroke(this)&&dinoTouchOver(at.x-player.x,at.y-player.y-dinoForegroundY(),player.scaleX)){
    this.petTouch={id:pointer.id,x:pointer.x,y:pointer.y,lastX:pointer.x,lastY:pointer.y,start:performance.now(),travel:0,done:false,cancelled:false};
    touchDirection=0;autoWalkDirection=0;player.setAccelerationX(0);player.setVelocityX(0);return;
   }
   touchDirection=pointer.x<this.scale.width/2?-1:1;
  });
  this.input.on('pointermove',pointer=>{
   const touch=this.petTouch;if(!touch||touch.id!==pointer.id||!pointer.isDown)return;
   const at=this.cameras.main.getWorldPoint(pointer.x,pointer.y);
   const over=dinoCanStroke(this)&&dinoTouchOver(at.x-player.x,at.y-player.y-dinoForegroundY(),player.scaleX,12);
   if(advanceDinoStroke(touch,pointer.x,pointer.y,performance.now(),over)==='stroke'){
    notePetInteraction();performAction('pet',true,dinoTouchHand(at.x-player.x,player.scaleX));
   }
  });
  this.input.on('pointerup',pointer=>{
   touchDirection=0;
   if(this.petTouch?.id===pointer.id){
    const touch=this.petTouch;this.petTouch=null;
    if(!dinoCanStroke(this))return;
    const at=this.cameras.main.getWorldPoint(pointer.x,pointer.y),now=performance.now();
    const over=dinoTouchOver(at.x-player.x,at.y-player.y-dinoForegroundY(),player.scaleX,12);
    const hand=dinoTouchHand(at.x-player.x,player.scaleX);
    if(advanceDinoStroke(touch,pointer.x,pointer.y,now,over)==='stroke')performAction('pet',true,hand);
    else if(over&&dinoTouchRelease(touch,pointer.x,pointer.y,now))performAction('pet',false,hand);
   }
  });this.input.on('pointerupoutside',()=>{touchDirection=0;this.petTouch=null;});this.input.on('gameout',()=>{touchDirection=0;this.petTouch=null;});
  this.lastPlayerContact=this.time.now;this.greetingPending=openingReunionAway<REUNION_MIN_AWAY;this.greetingUntil=0;queueDinoReunion(this,openingReunionAway);openingReunionAway=0;
  nextAutoBehavior=0;refreshMood();
  if($('#dinoPlanPanel')?.hidden===false){renderValleyPlan();renderMoreDinoPlans();}
  if(bootToPrivateChat&&window.Telegram?.WebApp?.initData){bootToPrivateChat=false;openPrivateChat();}
  // Phaser invoca update() automáticamente: no registrar un segundo listener.
  if(onlineRegistered||!window.Telegram?.WebApp?.initData)connectLive();if(onlineRegistered)syncFriendEffects();
 }


  renderHomeDecor(){
   this.homeDecorObjects?.forEach(o=>o.destroy());this.homeDecorObjects=[];
   if(!homeInside)return;
   const items=guestShelter?guestShelter.look.items||{}:homeDecor,edit=decorMode();
   for(const [key,item] of Object.entries(ROOM_CATALOG)){
    const fixed=item[5]==='fixed',chosen=activeRoomPlacement(key)||{x:item[3],y:item[4]},p=confineRoomFurniture(key,chosen.x,chosen.y);
    if(fixed){
     this.placeFixedRoomItem(key,p,chosen.flip===true);
     if(!edit)continue;
    }else if(!items[key])continue;
    const g=this.add.container(p.x,visibleRoomFurnitureY(this,key,p.y)).setDepth(fixed?4.8:key==='rug'?2.43:item[5]==='wall'?2.5:2.65).setSize(item[1],item[2]);
    g.setData('furnitureKey',key);g.setData('furnitureColor',roomItemColor(key));this.homeDecorObjects.push(g);
    if(!fixed){const art=this.add.container(0,0).setScale(chosen.flip?-1:1,1);g.add(art);paintRoomFurniture(this,art,key);}
    if(!edit){
     if(key==='sofa'||key==='lamp'&&!guestShelter){
      g.setInteractive({useHandCursor:true});
      g.on('pointerdown',(_ptr,_x,_y,event)=>event?.stopPropagation?.());
      g.on('pointerup',(_ptr,_x,_y,event)=>{event?.stopPropagation?.();if(key==='sofa')useRoomSofa();else toggleRoomLamp();});
     }
     continue;
    }
    const outline=this.add.rectangle(0,0,item[1]+6,item[2]+6,0xffd770,.08).setStrokeStyle(3,0xffdd85).setVisible(roomSelection===key);g.add(outline);g.setData('roomOutline',outline);
    g.setInteractive({useHandCursor:true});this.input.setDraggable(g);
    g.on('pointerdown',(_ptr,_x,_y,event)=>{event?.stopPropagation?.();setRoomSelection(key);});
   }
   this.roomLampArtState=roomLampOn();updateRoomUseButtons();updateRoomLampLighting(this);
   if(!this.homeDragBound){
    this.homeDragBound=true;
    this.input.on('dragstart',(_pointer,obj)=>{if(decorMode()&&this.homeDecorObjects.includes(obj))setRoomSelection(obj.getData('furnitureKey'));});
    this.input.on('drag',(_pointer,obj,x,y)=>{
     if(!decorMode()||!this.homeDecorObjects.includes(obj))return;
     const key=obj.getData('furnitureKey'),p=confineRoomFurniture(key,x,y);obj.setPosition(p.x,visibleRoomFurnitureY(this,key,p.y));
     if(ROOM_CATALOG[key][5]==='fixed')this.placeFixedRoomItem(key,p,homeDecorPositions[key]?.flip===true);
    });
    this.input.on('dragend',(_pointer,obj)=>{
     if(!decorMode()||!this.homeDecorObjects.includes(obj))return;
     const key=obj.getData('furnitureKey'),p=confineRoomFurniture(key,obj.x,obj.y);
     rememberDecorUndo();homeDecorPositions[key]={...p,flip:homeDecorPositions[key]?.flip===true};saveHomeDecor();
    });
   }
  }
  placeFixedRoomItem(key,p,flip){
   const fixed=this.fixedRoomItems?.[key];if(!fixed)return;
   const y=visibleRoomFurnitureY(this,key,p.y);fixed.setPosition(p.x-this.homeInterior.x,y-this.homeInterior.y).setScale(flip?-1:1,1);
   const color=roomItemColor(key);fixed.setData('furnitureColor',color);
   if(key==='bowl'){this.bowlTouch?.setPosition(p.x,y+2);this.bowlCeramic?.setFillStyle(roomColorTone(color,0x35687c)).setStrokeStyle(3,roomColorTone(color,0x244d62,-.3));}
   if(key==='litter'){if(color==='original')this.litterTrayArt?.clearTint();else this.litterTrayArt?.setTint(roomColorTone(color,0xffffff,.48));}
   if(key==='bed'&&this.bedBlanket){
    const g=this.bedBlanket;g.clear();
    if(color!=='original'){
     g.fillStyle(roomColorTone(color,0x88a99a,-.25));g.fillRoundedRect(-21,-19,93,15,5);
     g.fillStyle(roomColorTone(color,0x88a99a,.1));g.fillRoundedRect(-19,-19,90,11,4);
     g.lineStyle(1.3,roomColorTone(color,0x88a99a,.5));g.lineBetween(-16,-9,66,-9);
    }
   }
  }
  applyLocalWeather(w){
   this.lastSkyRefresh=-30000;
   const cloud=Number(w?.cloud_cover??0);this.weatherFxCode=null;
   this.weatherClouds?.forEach((cl,i)=>cl.setAlpha(Math.max(.04,Math.min(.92,cloud/100*.9+(i%3)*.025))));
  }
  updateWeatherEffects(time,delta){
   if(time>=(this.nextSharedWeatherTick??0)){this.nextSharedWeatherTick=time+500;updateSharedWeather();}
   const w=localWeather,isDay=worldSceneLight?.isDay!==false,lite=lighterDinoEffects();
   syncDinoAmbientTweens(this,lite,isDay,homeInside);
   const v=this.cameras.main.worldView,solar=worldSceneLight?.window;
   if(solar&&!homeInside&&isDay){
    const t=Math.max(0,Math.min(1,(worldWeatherClock()-solar[0])/(solar[1]-solar[0])));
    this.localSun?.setPosition(v.left+v.width*(.20+t*.59),v.top+v.height*(.26-Math.sin(t*Math.PI)*.17));
   }else if(!isDay&&!homeInside)this.localMoon?.setPosition(v.left+v.width*.69,v.top+v.height*.13);
   const cloudCover=Number(w?.cloud_cover??0),wetSky=dinoRainNow(w);this.localSun?.setVisible(!homeInside&&isDay&&!!solar&&cloudCover<78&&!wetSky);
   this.localMoon?.setVisible(!homeInside&&!isDay&&cloudCover<82&&!wetSky);
   if(this.weatherDay!==isDay){
    this.weatherDay=isDay;this.nightOverlay?.setAlpha(isDay?0:.32);
    this.stars?.forEach(st=>st.setVisible(!isDay));
   }
   syncGameSky(this);
   const code=Number(w?.weather_code??0),wind=Number(w?.wind_speed_10m??0),tunnel=inLavaTunnel(player?.x),visibleWind=!homeInside&&!plotReturn&&!tunnel&&wind>=18&&!lite&&!reduceWindMotion(this);
   if(this.weatherFxCode!==code||this.weatherFxWind!==visibleWind||this.weatherFxInside!==homeInside||this.weatherFxTunnel!==tunnel||this.weatherFxLite!==lite){
    this.weatherFxCode=code;this.weatherFxWind=visibleWind;this.weatherFxInside=homeInside;this.weatherFxTunnel=tunnel;this.weatherFxLite=lite;
    this.hasRain=!homeInside&&!tunnel&&[51,53,55,56,57,61,63,65,66,67,71,73,75,77,80,81,82,85,86,95,96,99].includes(code);
    this.hasWind=visibleWind;
    this.weatherRain?.forEach((d,i)=>d.setVisible(this.hasRain&&(!lite||i<22)));this.weatherWind?.forEach(d=>d.setVisible(this.hasWind));
   }
   if(!this.hasRain&&!this.hasWind)return;
   const snow=[71,73,75,77,85,86].includes(code),direction=w?.wind_direction_10m;
   const windX=direction==null?0:-Math.sin(direction*Math.PI/180)*wind;
   const vx=windX*delta*.012;
   const width=this.scale.width,height=this.scale.height;
   if(this.hasRain)for(let i=0,n=Math.min(this.weatherRain.length,lite?22:Infinity);i<n;i++){
    const d=this.weatherRain[i];let x=d.x+vx+delta*.015,y=d.y+delta*(snow?.12:.62);
    if(y>height+25){y=-20;x=Math.random()*width;}if(x< -20)x=width+20;if(x>width+20)x=-20;
    d.setPosition(x,y);d.setTo(0,0,snow?1:3,snow?5:15);
   }
   this.weatherWind?.forEach((d,i)=>{if(!d.visible)return;const y=(i*41+(time*.025))%height,x=((i*89+worldWeatherClock()*(Math.sign(windX)||1)*.12)%width+width)%width;d.setPosition(x,y);d.setTo(0,0,(Math.sign(windX)||1)*(18+Math.min(30,wind)),0);});
  }

 update(time,delta){
  if(!player||hiddenAt)return;
  warmGameArt(this);
  syncWalkingRoad(this);syncParcelView(this);
  if(Number.isFinite(this.quietLandingX)&&Math.abs(logicalRoadX(player.x,this)-this.quietLandingX)>27)this.quietLandingX=null;
  if(this.rexRefreshAfterBall&&!this.activeSoccerBalls?.size)applyDinoArtWhenReady();
  if(this.npcArtWaiting&&!homeInside&&!plotReturn&&!neighborhood?.ball&&!this.activeSoccerBalls?.size&&!npcs.some(n=>n.joinedGame)&&!this.npcArtInstallQueued){
   this.npcArtInstallQueued=true;
   deferDinoArt(()=>{
    this.npcArtInstallQueued=false;
    if(this===sceneRef&&!hiddenAt&&!homeInside&&!plotReturn&&!neighborhood?.ball&&!this.activeSoccerBalls?.size&&!npcs.some(n=>n.joinedGame))installNpcArt(this);
   });
  }
  const cameraSize=this.scale.width+'x'+this.scale.height;
  if(homeInside&&this.shelterCameraSize!==cameraSize)fitShelterCamera(this);
  else if(!homeInside&&this.outdoorCameraSize!==cameraSize)followDinoOutdoors(this);
  syncOutdoorLaneCamera(this);
  syncGameSky(this);updateDinoAmbience(time);
  if($('#shelterHub')?.hidden===false||$('#caveMemoryPanel')?.hidden===false||$('#fossilPanel')?.hidden===false){stopScooterRoll();player.setAccelerationX(0);player.setVelocityX(0);return;}
  if(resumeClock){lastHud=time;lastSave=time;resumeClock=false;delta=0;}
  cullScenery(this);
  const hidePublicLake=homeInside||!!plotReturn;
  if(this.lakeFront&&this.lakeFront.visible===hidePublicLake)this.lakeFront.setVisible(!hidePublicLake);
  if(!homeInside&&this.riverSurface&&Math.abs(player.x-4115)<850)this.riverSurface.tilePositionX=time*.021;
  this.updateWeatherEffects(time,delta);updateLavaTrail(this,time);updateVolcanicWildlife(this,time,delta);updateBrachiosaurHerd(this,time,delta);updatePteroTrail(this,time,delta);updateHomeTree(this,time);updateMudTrail(this,time);updateWindScenery(this,time);drawTrailPuddles(this,time);paintForestFireflies(this,time);syncShelterWindow(this,time);updateLitterCleaning(this,time);
  if(this.bowlTouch?.input)this.bowlTouch.input.enabled=homeInside&&!decorMode();
  if(homeInside&&this.roomLampArtState!==roomLampOn())this.renderHomeDecor();
  if(homeInside&&this.roomSleepControls!==isSleeping){this.roomSleepControls=isSleeping;updateRoomUseButtons();}
  updateRoomLampLighting(this);
  const dimBedroom=!this.roomLampLighting?.visible&&homeInside&&isSleeping&&worldSceneLight?.isDay===false;
  if(this.bedtimeShade?.visible!==dimBedroom)this.bedtimeShade?.setVisible(dimBedroom);
  const choosingFossilPartner=$('#fossilPartners')?.hidden===false;
  const butterflyJump=this.updateButterflies(time,choosingFossilPartner||isCoopFossilOpen()||isTttBoardOpen()||!!this.gardenNook?.run||!!this.lakeHerdWatch||!!this.lakeStone||!!this.fireflyWatch||!!this.hillRace);
  if(homeInside){player.setX(Phaser.Math.Clamp(player.x,1300,1900));player.setY(Phaser.Math.Linear(player.y,roomPetTargetY(this),.26));player.body?.setAllowGravity(false);player.body?.setVelocityY(0);player.body?.setAccelerationY(0);}else if(player.body&&!player.body.allowGravity){player.body.setAllowGravity(true);}
  for(const n of npcs){n.obj.setVisible(!homeInside&&!plotReturn);changeDepth(n.obj,3+Math.round(n.obj.y/8)*.008);}
  const lifeStage=ageInfo().stage,readTime=Date.now();
  const roadBlocked=!!neighborhood&&(liveMeetVisit?.pending||neighborhoodMailbox||$('#plotVisitConfirm')?.hidden===false||plazaOpen||$('#privateChatOverlay')?.hidden===false||$('#socialHub')?.hidden===false);
  const textEntry=rexRallyUi.active()||roadBlocked||dinoTextControl(document.activeElement)||$('#dinoDestinations')?.hidden===false||choosingFossilPartner||isCoopFossilOpen()||isTttBoardOpen();
  const steering=textEntry?0:steeringDirection();
  const keyboardLeft=!textEntry&&(cursors.left.isDown||keys.A.isDown),keyboardRight=!textEntry&&(cursors.right.isDown||keys.D.isDown);
  if(neighborhood)updateStreetNeighbors(steering||Number(keyboardRight)-Number(keyboardLeft));
  updateNeighborGame(this,time,steering||keyboardLeft||keyboardRight);
  updateDinoWash(this,time,steering||keyboardLeft||keyboardRight);
  paintDinoThermalProp(this,time);
  updateDinoBowl(this,time,steering||keyboardLeft||keyboardRight);
  updateDinoMealVisual(this,time,steering||keyboardLeft||keyboardRight);
  const raceCountdown=updateHillRace(this,time);
  const careBeat=raceCountdown||readTime<(this.careBeatUntil??0);
  const manualLeft=!careBeat&&(keyboardLeft||steering<0),manualRight=!careBeat&&(keyboardRight||steering>0);
  const manual=manualLeft||manualRight;
  if(this.sofaRest){const sofa=getRoomObject(this,'sofa');if(manual||!sofa||Math.abs(sofa.x-this.sofaRest.x)>1)stopRoomSofa(this);}
  const rainCalm=updateRainTogether(this,time,manual),fireflyPose=updateFireflyWatch(this,time,manual),stonePose=updateLakeStone(this,time,manual),herdPose=updateLakeHerdWatch(this,time,manual||textEntry||$('#needsPanel')?.hidden===false||$('#dinoMissionsPanel')?.hidden===false||$('#festivalPanel')?.hidden===false||$('#dinoPlanPanel')?.hidden===false||$('#socialHub')?.hidden===false||$('#plazaChatOverlay')?.hidden===false||$('#privateChatOverlay')?.hidden===false);paintRainOnGlass(this,time);
  if(this.dinoPlanMotion&&readTime>=this.dinoPlanMotion.until){setMapRoute(null);player.setVelocityX(0);}
  const route=routeDecision(logicalRoadX(player.x,this),this.mapRoute,manual,['bowl','fountain','sofa','water-valley'].includes(this.dinoPlanMotion?.kind)?9:this.destinationRoute?.reach??32);
  if(route.finish||route.cancel){
   const kind=this.dinoPlanMotion?.kind,destination=this.destinationRoute;
   setMapRoute(null,route.finish&&!kind&&!destination);autoWalkDirection=0;autoWalkUntil=0;
   if(route.finish){player.setVelocityX(0);if(kind)finishDinoPlan(kind);else if(destination?.key==='home-tree'&&!careMemory.homeTreeAt)toast('🌱 Toca la tierra junto al refugio para plantar el árbol.');else if(destination)mapActivityArrival(destination,destination.title);}
  }
  if(manual){notePetInteraction();stopDinoReunion(this);this.petTouch=null;this.petComfortAt=null;if(this.accompaniedBedWalk)cancelDinoBedWalk(this);}
  if(manual||route.direction){this.lastPlayerContact=time;this.greetingUntil=0;this.greetingPending=false;autoWalkDirection=0;autoWalkUntil=0;nextAutoBehavior=time+20000;if(specialAnim)specialAnim='';}
  const interactionNow=performance.now();updatePetIdle(interactionNow);
  confinePrivatePlotPlayer(this,player);
  if(autoWalkDirection&&time>=autoWalkUntil)autoWalkDirection=0;
  if(specialAnim&&readTime>=specialAnimUntil)specialAnim='';
  const bed=!!this.bedWalk;
  const acting=decorMode()||!!this.sofaRest||careBeat||Object.values(dinoCareAnimations).includes(specialAnim);
  const garden=gardenNookMotion(this,time,interactionNow,textEntry||manual||acting||bed||rainCalm||fireflyPose||stonePose||!!specialAnim||
   ['#needsPanel','#dinoMissionsPanel','#festivalPanel','#dinoPlanPanel','#socialHub','#plazaChatOverlay','#privateChatOverlay'].some(id=>$(id)?.hidden===false));
  syncLakeStoneBanks(this);syncFossilGround(this);syncCaveMemoryCrystals(this,time);updateNearbyInteractionHint(this,time,manual||!!route.direction);
  const canTravel=!isSleeping&&!bed&&!acting;
  updateFirstWalkMotion(this,canTravel,manualLeft,manualRight);
  const left=canTravel&&(manualLeft||(!manualRight&&(route.direction<0||garden.direction<0||!garden.direction&&!garden.pose&&autoWalkDirection<0))),right=canTravel&&(manualRight||(!manualLeft&&(route.direction>0||garden.direction>0||!garden.direction&&!garden.pose&&autoWalkDirection>0)));
  const topSpeed=this.scooter?345:({Bebé:260,Joven:310,Adulto:290,Anciano:205})[lifeStage];
  const cap=route.direction?Math.min(topSpeed,Math.max(85,Math.abs(this.mapRoute-player.x)*2.5)):topSpeed;
  player.setMaxVelocity(garden.direction?Math.min(89,Math.max(34,Math.abs((this.gardenNook.run?.x??player.x)-player.x)*3)):!manual&&!route.direction&&autoWalkDirection?105:!this.scooter&&meters.energy<15?cap*.75:cap,900);
  if(isSleeping){lastActivity='sleep';player.setAccelerationX(0);player.setVelocityX(0);meters.energy=Math.min(100,meters.energy+(homeInside?1.15:.22)*delta/1000);}
  else if(bed||acting||roadBlocked||neighborhood?.ball){player.setAccelerationX(0);player.setVelocityX(0);}
  else if(left!==right){const direction=left?-1:1;player.setAccelerationX(direction*(meters.energy<15?620:920));player.setFlipX(left);}else{player.setAccelerationX(0);}
  const inRiver=updateRiverFootstep(this,player,time);
  const inLake=updateLakeFootstep(this,player,time);
  const waterContact=inRiver||inLake;
  const puddleContact=updateTrailPuddleFootstep(this,player,time);
  if(!homeInside&&player.x>3920&&player.x<4310&&player.body.bottom>GROUND_Y+106){
   const bank=riverRescueX(player.x,this.lastDryX,route.direction||Number(right)-Number(left));
   player.body.reset(bank,OUTDOOR_SPAWN_Y);player.setVelocity(0,0);nextAutoJump=time+210;
   toast('💧 De vuelta a la orilla.');
  }
  const onFloor=homeInside||!!player.body.blocked.down;
  if(!homeInside&&onFloor&&(player.x<=3910||player.x>=4320))this.lastDryX=player.x;
  if(onFloor)this.lastOnGround=time;
  const justDown=Phaser.Input.Keyboard.JustDown;
  if(!textEntry&&(justDown(cursors.up)||justDown(cursors.space)))queueDinoJump();
  const buffered=!this.neighborGame&&time<=this.jumpBufferedUntil;
  const riverJump=onFloor&&(left||right)&&player.x>3860&&player.x<4370&&time>=nextAutoJump;
  const jump=!homeInside&&!isSleeping&&!bed&&((buffered&&time-this.lastOnGround<95)||riverJump||(onFloor&&butterflyJump));
  if(jump){
   this.jumpBufferedUntil=-Infinity;this.lastOnGround=-Infinity;nextAutoJump=time+680;
   if(acting)specialAnim='';
   player.setVelocityY(lifeStage==='Anciano'?-510:lifeStage==='Bebé'?-530:-570);
  }
  const grounded=onFloor&&!jump;
  updateDinoWish(this,time,keyboardLeft||keyboardRight||!!steering,acting||bed||textEntry,grounded,!!route.direction,waterContact);
  if(!nextAutoBehavior)nextAutoBehavior=time+26000+Math.random()*12000;
  offerCareMemoryGreeting(this,time,specialAnim!=='dino-wake'&&grounded&&!bed&&!acting&&!isSleeping&&!manual&&!route.direction&&!this.scooter&&!waterContact&&!plotReturn&&Math.abs(player.body.velocity.x)<12);
  updateDinoInitiative(this,time,!herdPose&&!this.gardenNook?.run&&specialAnim!=='dino-wake'&&grounded&&!bed&&!acting&&!isSleeping&&!manual&&!route.direction&&!this.scooter&&!waterContact&&!this.butterflyTarget&&Math.abs(player.body.velocity.x)<12);
  if(grounded&&this.greetingPending){this.greetingPending=false;this.greetingUntil=time+3650;this.lastPlayerContact=time;}
  const height=Math.max(0,GROUND_Y-player.body.bottom);
  this.rexGroundShadow?.setPosition(player.x,GROUND_Y+1+dinoForegroundY()).setScale(Math.max(.45,1-height/220),1).setAlpha(Math.max(.08,.26-height/700)).setVisible(!homeInside&&(player.x<=3920||player.x>=4310));
  if(grounded&&!this.wasGrounded&&!homeInside){
   this.landingAt=time;
   if(!waterContact&&!puddleContact){
    makeDinoDust(this,4,player.body.bottom);
    const air=this.dinoLandingAudio;
    if(air?.launch&&time-air.at<120&&Math.abs(player.x-air.x)<85&&air.vy>115&&!this.scooter)
     playDinoSound('landSoft',dinoStepSurface(player.x,false),Phaser.Math.Clamp(air.vy/470,.55,1));
   }
  }
  if(grounded||homeInside)this.dinoLandingAudio=null;
  else this.dinoLandingAudio={launch:jump||!!this.dinoLandingAudio?.launch||player.body.velocity.y< -125,vy:player.body.velocity.y,x:player.x,at:time};
  this.wasGrounded=grounded;
  const landing=grounded&&time-this.landingAt<160;
  // Keep the physics sprite at its age scale. Breathing and landing are atlas frames,
  // not changes to the collider's size. Changing it here caused false airborne frames.
  this.butterflyGlance=dinoLookAtButterfly(this.butterflyGlance,this.butterflyInSight&&grounded&&!landing&&!manual&&!route.direction&&Math.abs(player.body.velocity.x)<13,time);
  const cryStill=currentMood==='Llorando'&&!acting&&!specialAnim&&!manual&&!route.direction&&!this.scooter&&grounded&&!landing&&Math.abs(player.body.velocity.x)<13;
  this.cryStillAt=cryStill?(this.cryStillAt??time):null;
  const canSitToCry=cryStill&&time-this.cryStillAt>=PET_CRY_REST_MS&&interactionNow-petLastInteractionAt>=PET_CRY_REST_MS;
  let pose=dinoMotionPose({canSitToCry,sleep:isSleeping,bed,grounded,vy:player.body.velocity.y,vx:player.body.velocity.x,landing,action:specialAnim,mood:currentMood,lookUp:time<(this.butterflyGlance?.until??0),hunting:!!this.butterflyTarget,seated:petBored&&!this.scooter});
  if(grounded&&!bed&&!isSleeping&&!specialAnim&&Math.abs(player.body.velocity.x)<13&&!landing&&pose==='dino-idle'){
   if(player.anims.currentAnim?.key==='dino-blink'&&player.anims.isPlaying)pose='dino-blink';
   else if(time>=nextBlinkAt){nextBlinkAt=time+4600+Math.random()*5900;pose='dino-blink';}
  }
  if(garden.pose&&grounded&&!landing)pose=garden.pose;
  if(this.petWish?.phase==='rolling'&&grounded&&!landing)pose='dino-play';
  if(grounded&&!this.scooter&&!manual&&!specialAnim&&!isSleeping){
   if(neighborhood?.ball)pose='dino-play';
   else if(time<(neighborhood?.happyUntil??0))pose='dino-happy';
  }
  if(!isSleeping&&time<(this.butterflyBiteUntil??0))pose='dino-eat';
  updateScooter(this,delta);syncScooterRoll(this,grounded,waterContact,puddleContact);
  if(this.scooter&&grounded&&!specialAnim&&!isSleeping)pose='dino-scoot-'+this.scooter.pose;
  if(!isSleeping&&!acting&&!bed&&!landing&&!this.scooter&&!waterContact&&grounded&&!manual&&!route.direction&&Math.abs(player.body.velocity.x)<13&&time<(this.greetingUntil??0)&&['Contento','Feliz'].includes(currentMood))pose='dino-hello';
  if(this.reunionActive?.pose&&!this.scooter&&!landing&&!bed&&grounded)pose=this.reunionActive.pose;
  if(rainCalm&&this.anims.exists('dino-soften'))pose='dino-soften';
  if(fireflyPose&&grounded&&!acting)pose=fireflyPose;
  if(stonePose&&grounded&&!acting)pose=stonePose;
  if(herdPose&&grounded&&!acting)pose=herdPose;
  const cue=dinoBodyCue({pose,available:!herdPose&&!garden.pose&&grounded&&!landing&&!bed&&!acting&&!rainCalm&&!fireflyPose&&!stonePose&&!isSleeping&&!manual&&!route.direction&&!this.scooter&&!waterContact&&!specialAnim&&!this.reunionActive&&time>=(this.greetingUntil??0)&&Math.abs(player.body.velocity.x)<13,
   sick:petLife.sick,mood:currentMood,thermal:lastThermalStatus,stroked:!!this.petComfortStroke,hand:this.rexPosesApplied?this.petComfortHand:0,comfortMs:this.petComfortAt==null?-1:readTime-this.petComfortAt});
  if(cue&&this.anims.exists(cue))pose=cue;
  const idleAttention=petBored&&currentMood==='Aburrido'&&!textEntry&&!plotReturn&&!isSleeping&&!bed&&!acting&&!landing&&grounded&&!manual&&!route.direction&&
   !this.scooter&&!waterContact&&!cue&&!fireflyPose&&!stonePose&&!rainCalm&&!this.reunionActive&&!specialAnim&&time>=(this.greetingUntil??0)&&Math.abs(player.body.velocity.x)<13;
  this.idleAttention=dinoIdleAttention(this.idleAttention,petBored,idleAttention,time);
  if(idleAttention&&time<(this.idleAttention?.until??0)&&this.anims.exists('dino-sorrow'))pose='dino-sorrow';
  if(this.sofaRest){pose='dino-seated';player.setFlipX(false);meters.energy=Math.min(100,meters.energy+.14*delta/1000);}
  pose=dinoTiredGait(this,pose,grounded&&!landing&&!bed&&!acting&&!this.scooter&&!waterContact);
  const currentPose=player.anims.currentAnim?.key;
  const seatedMood=['dino-seated','dino-cry'];
  if(seatedMood.includes(pose)&&!seatedMood.includes(currentPose)){
   if(currentPose!=='dino-sit-down'||player.anims.isPlaying)pose='dino-sit-down';
  }
  if(currentPose!==pose){
   const keepPhase=DINO_CONTACT_GAITS.has(pose)&&DINO_CONTACT_GAITS.has(currentPose)&&player.anims.currentFrame;
   player.anims.play(keepPhase?{key:pose,startFrame:keepPhase.index-1}:pose,true);
  }
  const strideSpeed=Math.abs(player.body.velocity.x);
  observeDinoScreenTravel(!homeInside&&!roadBlocked&&!isSleeping&&strideSpeed>12&&(manual||!!route.direction||!!autoWalkDirection||!!this.hillRace));
  if(dinoFootPlant(this,player,grounded&&!this.scooter&&!isSleeping&&!acting&&strideSpeed>18)){
   if(waterContact){
    const stamp=inLake?'lakeLastSplashAt':'riverLastSplashAt';
    if(time-(this[stamp]??-Infinity)>130){
     this[stamp]=time;
     makeRiverSplash(this,player.x,inLake?'lake-shallows':inRiver,player.body.velocity.y,player.body.velocity.x);
    }
   }else{
    const pressure=Phaser.Math.Clamp(.66+strideSpeed*.0012,.70,1);
    playDinoSound('step',dinoStepSurface(player.x,puddleContact),pressure*(player.anims.currentFrame.index===6?.9:1));
    if(puddleContact){
     const puddle=trailPuddleAt(player.x,player.body.blocked.down,this.trailWet??0);
     if(puddle){
      this.trailSplashAt=time;
      this.trailSplash={at:time,x:player.x,y:puddle.y,dir:Math.sign(player.body.velocity.x),size:.95};
     }
    }else if(!homeInside&&strideSpeed>95)makeDinoDust(this,1,player.body.bottom);
   }
  }
  if(['dino-hello','dino-affection','dino-cry','dino-sick','dino-lean','dino-lean-left','dino-lean-right','dino-soften','dino-sorrow'].includes(pose))player.setFlipX(false);
  updatePetExpression(this,time,pose);updateDinoWardrobe(this,pose);paintLitterOdor(this,time);updateFestiveDecor(this,pose);
  if(time>=(this.nextValleyProgress??0)){this.nextValleyProgress=time+1300;checkValleyChoiceProgress();}
  if(time>=(this.nextFestivalBadge??0)){this.nextFestivalBadge=time+60000;syncFestivalBadge();loadFestivalCalendar();}
  
  if(!this.gardenNook?.run&&!acting&&!bed&&!this.scooter&&!route.direction&&!isSleeping&&!petBored&&!choosingFossilPartner&&!isCoopFossilOpen()&&!isTttBoardOpen()&&grounded&&!manualLeft&&!manualRight&&Math.abs(player.body.velocity.x)<8&&!specialAnim&&!cue?.startsWith('dino-lean')&&cue!=='dino-soften'&&time>=nextAutoBehavior){
   const age=ageInfo(),seed=(Math.floor(bornAt/1000)%101)/100,x=player.x;
   const friend=npcs.find(n=>!homeInside&&Math.abs(n.x-x)<155),water=homeInside||(x>560&&x<1120)||(x>3930&&x<4300);
   const roll=Math.random(),intent=choosePetIntent(meters,petLife,{indoors:homeInside,water,friend:!!friend,curious:age.stage==='Bebé'||seed>.51,roll});
   // Calm intervals are a state, not a repeating emote. Avoid parroting the same request.
   nextAutoBehavior=time+25000+Math.random()*23000;
   if(intent===this.lastPetIntent&&time-(this.lastPetIntentAt??0)<65000){
    nextAutoBehavior=Math.max(nextAutoBehavior,(this.lastPetIntentAt??0)+65000);
   }else{
   const gesture=(anim,ms)=>{specialAnim=anim;specialAnimUntil=Date.now()+ms;};
   this.lastPetIntent=intent;this.lastPetIntentAt=time;
   switch(intent){
    case 'recover':gesture('dino-sick',900);break;
    case 'cough':gesture('dino-sick',1050);break;
    case 'find-water':showPetThought('💧');break;
    case 'rest':showPetThought('💤');break;
    case 'console':if(currentMood!=='Llorando')gesture('dino-sad',1250);showPetThought('💚');break;
    case 'shake':gesture('dino-wash',680);showPetThought('🫧');break;
    case 'hungry':showPetThought('🍎');gesture('dino-sad',860);break;
    case 'invite':if(friend)player.setFlipX(friend.x<x);gesture('dino-play',650);showPetThought(homeInside?'🧸':'⚽');break;
    case 'greet':player.setFlipX(friend.x<x);gesture('dino-happy',880);showPetThought('👋');break;
    case 'explore':if(!homeInside)gesture('dino-look-up',700);break;
    case 'affection':gesture('dino-affection',1100);showPetThought('💚');break;
    case 'delight':gesture(roll<.73?'dino-dance':'dino-happy',1100);break;
    default:break;
   }
   }
  }
  if(homeInside&&!guestShelter&&!decorMode()&&!this.sofaRest&&!bed&&!isSleeping&&!manualLeft&&!manualRight&&!actionLock&&(!specialAnim||Date.now()>=specialAnimUntil)&&Date.now()>=nextPottyAt){
    const dx=roomFixedX('litter')-player.x;
    if(Math.abs(dx)<55){autoWalkDirection=0;autoWalkUntil=0;player.setAccelerationX(0);player.setVelocityX(0);beginLitterVisit(this);}
    else if(!autoWalkDirection){autoWalkDirection=dx<0?-1:1;autoWalkUntil=time+700;}
   }
   if(time-lastHud>1000){const seconds=Math.min(3,(time-lastHud)/1000);updateThermalStatus(seconds,waterContact);advanceDinoPassiveNeeds(meters,seconds,{inside:homeInside,walking:Math.abs(player.body.velocity.x)>24,sleeping:isSleeping,plaza:!plotReturn&&onSharedPlaza(player.x),hot:lastThermalStatus==='hot',litter:poopCount});const health=advancePetLife(petLife,meters,seconds,{resting:isSleeping,sheltered:homeInside});if(health==='sick'||health==='recovered')saveProgress();if(health==='recovered')showPetThought('💚');updateHud();refreshMood();lastHud=time;}
  if(time-lastSave>12000){savedWorldX=homeInside?homeReturnX:logicalRoadX(player.x,this);saveProgress();lastSave=time;}savedWorldX=homeInside?homeReturnX:logicalRoadX(player.x,this);
  const npcWorld={now:time,wet:(localWeather?.precipitation??0)>0,dark:worldSceneLight?.isDay===false,playerX:homeInside||plotReturn||isSleeping?null:player.x,neighbors:npcs};
  npcs.forEach(n=>{updateNeighbor(n,npcWorld);n.shadow?.setPosition(n.obj.x,GROUND_Y+1).setVisible(!homeInside&&!plotReturn);});
  const near=homeInside||isSleeping||plotReturn?null:npcs.filter(n=>Math.abs(n.x-player.x)<110).sort((a,b)=>Math.abs(a.x-player.x)-Math.abs(b.x-player.x))[0];
  if(near&&!near.joinedGame&&lastNearbyNpc!==near.name){if(speakNeighbor(near,'near',time))lastNearbyNpc=near.name;}
  else if(!near){
   lastNearbyNpc='';
   if(homeInside||plotReturn){const line=$('#neighborLine');if(line&&!line.hidden)line.hidden=true;}
  }
  if(liveRosterReady()&&!publicPlazaRetry)sendLivePetPosition(this,time);
  syncLiveShelter(time);drawShelterGift(this);drawDinoNursery(this);
  const peerNow=performance.now();
  Object.values(peerSprites).forEach(p=>{
   const indoor=homeInside?shelterPeers.get(p.uid):null;
   const show=homeInside?!!indoor:livePeerVisible(livePeers[p.uid],p.uid,peerNow);
   const targetX=indoor?indoor.x/100*WORLD_W+(isSleeping&&indoor.state==='sleep'?(indoor.atOwnShelter?-55:55):0):livePeers[p.uid]?livePeerSceneX(livePeers[p.uid]):p.targetX,targetY=indoor?indoor.y:p.targetY;
   const wasVisible=p.sprite.visible;
   if(wasVisible!==show)p.sprite.setVisible(show);
   p.bubble?.setVisible(show);p.badge?.setVisible(show);
   if(!show){p.rideArt?.deck.setVisible(false);if(wasVisible)p.sprite.anims.pause();return;}
   if(!wasVisible){p.sprite.setPosition(targetX,targetY);p.sprite.anims.resume();warmPeerRex(this,p);}
   const moving=Math.abs(targetX-p.sprite.x)>3||Math.abs(targetY-p.sprite.y)>3;
   p.sprite.x=Phaser.Math.Linear(p.sprite.x,targetX,.22);p.sprite.y=Phaser.Math.Linear(p.sprite.y,targetY,.28);
   p.sprite.setFlipX(!!(indoor?.facing??p.facing));p.sprite.setScale(p.look.scale,p.look.scale*(p.crouching?.84:1));
   if(!p.roadRender){p.roadRender=true;enableRoadPetRendering(p.sprite);}
   const pose=indoor?.state??p.state,state=Object.hasOwn(peerRexClips,pose)?pose:moving?'run':'idle',anim=p.key+'-'+state;
   const ride=indoor?null:livePeers[p.uid]?.ride;
   const riding=typeof ride==='string'&&Object.hasOwn(DINO_RIDES,ride);
   const clip=riding&&state!=='jump'&&this.anims.exists(p.key+'-scoot-'+(livePeers[p.uid]?.ridePose||'glide'))?
    p.key+'-scoot-'+(livePeers[p.uid]?.ridePose||'glide'):riding&&state!=='jump'?p.key+'-idle':anim;
   if(p.sprite.anims.currentAnim?.key!==clip)p.sprite.anims.play(clip,true);
   syncRemoteDinoRide(this,p,riding?ride:null);
   if(p.key==='dino')p.sprite.setTint(hexColor(p.look.skin));
   p.badge?.setPosition(p.sprite.x,p.sprite.y-66*p.look.scale+dinoForegroundY(p.sprite));
   p.bubble?.setPosition(p.sprite.x,p.sprite.y-104+dinoForegroundY(p.sprite));
  });

  const zone=plotReturn?(liveRoom==='plot:mine'?'🏡 Mi Tierra':'🏡 Tierra de '+livePlotLabel.split(' · ')[0]):homeInside?dinoShelterCaption():activeMapZone(logicalRoadX(player.x,this)),zoneChip=$('#zone');
  if(zoneChip.textContent!==zone)zoneChip.textContent=zone;
  if(zoneChip.disabled)zoneChip.disabled=false;
  if(zoneChip.dataset.mapZone!==zone){zoneChip.dataset.mapZone=zone;zoneChip.setAttribute('aria-label','Abrir mapa · '+zone);}
  if($('#dinoDestinations')?.hidden===false)renderDinoDestinations(zone);
  syncWhisperTargets();if(choosingFossilPartner)renderFossilPartners();
  if(liveRoom===WORLD_LIVE_REQUEST&&liveRosterReady()&&!liveMeetVisit&&time>=(this.nextParcelIndex??0)){
  this.nextParcelIndex=time+1300;
  for(const side of ['left','right'])loadStreetNeighbors(this,roadProfiles(this,side));
 }
 if(time>=(this.nextMapPosition??0)){this.nextMapPosition=time+180;syncLiveMeetGuide();updateShelterButton(player.x);zoneChip.dataset.position=String(Math.round(player.x));
   if(!plotReturn&&!homeInside&&!neighborhood)discoverShelterMaterial(player.x);
   observeDinoPlace(this,zone,time,!plotReturn&&!homeInside);
   syncPostcardShortcut();renderPostcardMissions();renderRoadChallengeMissions();renderPostcardGallery();
  }
  updateExplorerQuest(zone);
  this.nearNpc=near;
 }
}
function dinoLivePositionInterval(otherPets,urgent){
 return urgent?85:otherPets>=19?165:100;
}
function sendLivePetPosition(scene,time){
 if(liveSocket?.readyState!==1||time-lastNetSend<85)return;
 const x=Math.round(logicalRoadX(player.x,scene)),road=liveRoom===WORLD_LIVE_REQUEST&&!homeInside&&!plotReturn&&(x<0||x>WORLD_W)?x:null;
 const nx=Math.round(Math.max(0,Math.min(WORLD_W,x))/WORLD_W*1000)/10,ny=Math.round(player.y),now=Date.now();
 const state=!homeInside&&!player.body.blocked.down?'jump':isSleeping?'sleep':specialAnim&&now<specialAnimUntil?specialAnim.replace('dino-',''):Math.abs(player.body.velocity.x)>10?'run':currentMood==='Feliz'?'happy':['Triste','Agotado','Sediento','Hambriento','Incómodo'].includes(currentMood)?'sad':'idle';
 const facing=!!player.flipX,crouched=!!crouching;
 const ride=!homeInside&&!isSleeping?scene.scooter?.sku??null:null,ridePose=ride?scene.scooter.pose:null;
 const urgent=scene.sendHomeAnchor||lastWhisperHome!==homeInside||state!==lastNetState||facing!==lastNetFacing||crouched!==lastNetCrouching||
  scene.lastLiveRide!==ride||scene.lastLiveRidePose!==ridePose||(scene.lastLiveRoad==null)!==(road==null);
 const populated=Number.isFinite(scene.liveMovePopulation)?scene.liveMovePopulation:0;
 if(time>=(scene.nextLiveMovePopulation??0)){
  scene.liveMovePopulation=Object.keys(livePeers).length;scene.nextLiveMovePopulation=time+1000;
 }
 if(time-lastNetSend<dinoLivePositionInterval(populated,urgent))return;
 if(!urgent&&now-lastWhisperMove<=4000&&Math.abs(nx-lastNetX)<=.12&&Math.abs(ny-lastNetY)<=3&&Math.abs((road??0)-(scene.lastLiveRoad??0))<=3)return;
 try{liveSocket.send(JSON.stringify({type:'move',x:nx,y:ny,facing,state,crouching:crouched,homeInside:!!homeInside,homeAnchor:scene.sendHomeAnchor===true,ride,ridePose,road}));}catch(_){return;}
 scene.lastLiveRide=ride;scene.lastLiveRidePose=ridePose;scene.lastLiveRoad=road;
 scene.sendHomeAnchor=false;lastWhisperMove=now;lastWhisperHome=homeInside;lastNetX=nx;lastNetY=ny;lastNetState=state;lastNetFacing=facing;lastNetCrouching=crouched;lastNetSend=time;
}
// Keep the renderer automatic. Android Telegram is the only container
// where one-frame blackouts have been observed on an actual device.
const DINO_SAFE_RENDER_STORAGE='capurex-render-recovery-v2';
function androidTelegramGraphics(){
 const app=window.Telegram?.WebApp;
 return !!app?.initData&&(/^android/i.test(app.platform||'')||/Android/i.test(navigator.userAgent));
}
function dinoRenderType(){
 try{const mode=sessionStorage.getItem(DINO_SAFE_RENDER_STORAGE);if(mode==='canvas')return Phaser.CANVAS;if(mode==='webgl')return Phaser.AUTO;}catch(_){}
 return androidTelegramGraphics()||DINO_APK_PREVIEW?Phaser.CANVAS:Phaser.AUTO;
}
let dinoFrameSample=null;
function dinoFrameHasImage(source){
 if(!source?.width||!source?.height)return false;
 try{
  if(!dinoFrameSample){
   const sample=document.createElement('canvas');sample.width=12;sample.height=8;
   dinoFrameSample=sample.getContext('2d',{willReadFrequently:true});
  }
  const ctx=dinoFrameSample;
  if(!ctx)return false;
  ctx.clearRect(0,0,12,8);
  ctx.drawImage(source,0,0,12,8);
  const bytes=ctx.getImageData(0,0,12,8).data;
  let lit=0,least=Infinity,most=-Infinity;
  for(let i=0;i<bytes.length;i+=4){
   if(bytes[i+3]<120)continue;
   const shade=bytes[i]*.26+bytes[i+1]*.58+bytes[i+2]*.16;
   if(shade>12)lit++;
   least=Math.min(least,shade);most=Math.max(most,shade);
  }
  return lit>=10&&most-least>=3;
 }catch(_){return false;}
}
function syncDinoTelegramChrome(app=window.Telegram?.WebApp,playing=gameStarted){
 if(!app?.initData)return;
 const header=playing?'#eaf0dc':'#e5f4d9',bottom=playing?'#d7e4c9':'#c2e3c2';
 // Telegram's dark sheet can otherwise show through the phone's safe areas.
 try{
  if(app.isVersionAtLeast?.('6.9'))app.setHeaderColor?.(header);
  else if(app.isVersionAtLeast?.('6.1'))app.setHeaderColor?.('bg_color');
 }catch(_){}
 try{if(app.isVersionAtLeast?.('6.1'))app.setBackgroundColor?.(bottom);}catch(_){}
 try{if(app.isVersionAtLeast?.('7.10'))app.setBottomBarColor?.(bottom);}catch(_){}
}
function bindDinoFramePresenter(game,surface,onStall,onResume){
 if(!androidTelegramGraphics()&&!DINO_APK_PREVIEW)return;
 let source=null,front=null,screen=null,lastGood=0;
 const remove=()=>{
  source?.classList.remove('dino-render-source');front?.remove();
  game.events.off('postrender',present);
 };
 const present=()=>{
  if(game!==window.__dinomundoPhaserGame||!gameStarted||document.hidden)return;
  // Do not read pixels back from a GPU every frame. This surface is for the
  // Android Telegram Canvas path; the existing WebGL fallback stays direct.
  if(game.renderer?.type!==Phaser.CANVAS){if(game.renderer)remove();return;}
  source=game.canvas;
  if(!source?.width||!source?.height||surface.clientWidth<100||surface.clientHeight<65)return;
  if(!dinoFrameHasImage(source)){
   if(front&&performance.now()-lastGood>650)onStall();
   return;
  }
  try{
   if(!front){
    front=document.createElement('canvas');
    front.className='dino-presented-frame';front.setAttribute('aria-hidden','true');
    screen=front.getContext('2d',{alpha:false});
    if(!screen){remove();return;}
   }
   if(front.width!==source.width||front.height!==source.height){
    front.width=source.width;front.height=source.height;
   }
   screen.globalCompositeOperation='copy';
   screen.drawImage(source,0,0);
   if(!front.isConnected){
    source.after(front);
    source.classList.add('dino-render-source');
   }
   lastGood=performance.now();
   if(surface.classList.contains('image-unavailable'))onResume();
  }catch(_){remove();}
 };
 game.events.on('postrender',present);
 game.events.once('destroy',remove);
}
function bindDinoRenderProtection(game){
 const surface=$('#scene'),warning=$('#dinoRenderWarning');
 if(!surface||!warning||!game)return;
 let source=null,checkTimer=0,checkAfter=0,blankFrames=0;
 const reset=()=>{
  clearTimeout(checkTimer);warning.hidden=true;
  surface.classList.remove('image-unavailable');
 };
 const warn=()=>{
  if(game!==window.__dinomundoPhaserGame||!gameStarted||document.hidden)return;
  surface.querySelector('.road-handoff-frame')?.remove();
  surface.classList.add('image-unavailable');warning.hidden=false;
 };
 const lost=event=>{
  // Allow the browser and Phaser to restore the existing scene first.
  event.preventDefault();
  clearTimeout(checkTimer);checkTimer=setTimeout(warn,650);
 };
 const restored=()=>{reset();blankFrames=0;watch();};
 const observe=()=>{
  if(game!==window.__dinomundoPhaserGame||!gameStarted||document.hidden)return;
  if(!source&&game.canvas){
   source=game.canvas;
   source.addEventListener('webglcontextlost',lost,{passive:false});
   source.addEventListener('webglcontextrestored',restored);
  }
  if(!source||surface.clientWidth<100||surface.clientHeight<65||performance.now()<checkAfter)return;
  checkAfter=performance.now()+140;
  if(dinoFrameHasImage(source)){
   game.events.off('postrender',observe);reset();
  }else if(++blankFrames>=4){
   game.events.off('postrender',observe);warn();
  }
 };
 function watch(){game.events.off('postrender',observe);game.events.on('postrender',observe);}
 watch();
 bindDinoFramePresenter(game,surface,warn,reset);
}
function retryDinoCompatibleImage(){
 const current=window.__dinomundoPhaserGame?.renderer?.type;
 const useCanvas=current==null?dinoRenderType()===Phaser.CANVAS:current===Phaser.CANVAS;
 try{sessionStorage.setItem(DINO_SAFE_RENDER_STORAGE,useCanvas?'webgl':'canvas');}
 catch(_){toast('No se pudo cambiar el modo de recuperación en este navegador.');return;}
 saveProgress();location.reload();
}

const config={type:dinoRenderType(),parent:'scene',width:960,height:540,backgroundColor:'#b6c8a9',physics:{default:'arcade',arcade:{gravity:{y:1250},debug:false}},scale:{mode:Phaser.Scale.RESIZE,autoCenter:Phaser.Scale.NO_CENTER},render:{antialias:true,pixelArt:false},scene:[ValleyScene]};

document.addEventListener('contextmenu',e=>{if(e.target.closest?.('#game button,#joystick'))e.preventDefault();});
document.addEventListener('selectstart',e=>{if(e.target.closest?.('#game'))e.preventDefault();});

let registrationPending=null,registrationTimer=null,registrationFailures=0,registrationNeedsReopen=false,liveReplaced=false;
function clearRegistrationRetry(){if(registrationTimer)clearTimeout(registrationTimer);registrationTimer=null;}
function ensureOnlineRegistration(manual=false){
 if(!gameStarted||hiddenAt||!capuOnlineAccount())return Promise.resolve(false);
 if(onlineRegistered)return Promise.resolve(true);
 if(registrationNeedsReopen)return Promise.resolve(false);
 if(registrationPending)return registrationPending;
 if(registrationTimer&&!manual)return Promise.resolve(false);
 clearRegistrationRetry();
 dinoLinkProblem='';liveFeed('🌐 Conectando tu dinosaurio a la plaza…');
 registrationPending=registerOnlinePet().then(ok=>{
  if(!ok)return false;
  onlineRegistered=true;registrationFailures=0;loadFriendInbox();void refreshDinoNursery(true);loadChatAlerts();
  if(!hiddenAt){reportPetSnapshot(true);if(sceneRef)connectLive(liveRoom);syncFriendEffects();flushPickupQueue();}
  if(!friendEffectsTimer)friendEffectsTimer=setInterval(syncFriendEffects,20000);
  return true;
 }).catch(error=>{
  onlineRegistered=false;dinoLinkProblem='retry';
  registrationNeedsReopen=[401,403].includes(error.status);
  if(registrationNeedsReopen){liveFeed('🌐 La sesión de Telegram ha caducado. Vuelve a abrir el juego desde el bot.');return false;}
  liveFeed('🔄 No se pudo conectar. Reintentando; puedes seguir jugando.');
  const delay=Math.min(30000,2000*2**Math.min(registrationFailures++,4));
  if(!hiddenAt)registrationTimer=setTimeout(()=>{registrationTimer=null;ensureOnlineRegistration();},delay);
  return false;
 }).finally(()=>{registrationPending=null;onlineCount();});
 onlineCount();return registrationPending;
}
window.addEventListener('online',()=>{if(!gameStarted||hiddenAt)return;if(onlineRegistered){flushPickupQueue();if(!liveReplaced){if(liveRetry)clearTimeout(liveRetry);liveRetry=null;connectLive(liveRoom);}}else ensureOnlineRegistration(true);});
async function registerOnlinePet(){if(capuAndroidOnline())return true;const tg=window.Telegram?.WebApp;if(!tg?.initData)return false;const response=await fetch('/api/setup',{method:'POST',headers:{'content-type':'application/json','x-telegram-init-data':tg.initData},signal:globalThis.AbortSignal?.timeout?.(8500),body:JSON.stringify({name:petName,species:'Dinosaurio',sex:sex==='macho'?'male':'female',color})});if(!response.ok){let detail='No se pudo registrar la mascota online.';try{const data=await response.json();detail=data.error||detail;}catch(_){}throw Object.assign(new Error(detail),{status:response.status});}return true;}
let dinoViewportBound=false,dinoViewportHeight=0,dinoLegacyViewport=null;
function validDinoHeight(value){return Number.isFinite(value)&&value>100?value:null;}
function layoutDinoChat(){
 const vv=window.visualViewport,tg=window.Telegram?.WebApp;
 const width=Math.max(1,Math.floor(vv?.width||window.innerWidth));
 const height=Math.max(1,Math.floor(Math.min(validDinoHeight(vv?.height)??window.innerHeight,validDinoHeight(tg?.viewportHeight)??Infinity)));
 const screen=$('#dinoChatScreen');if(!screen)return;
 screen.style.cssText='--chat-vw:'+width+'px;--chat-vh:'+height+'px;--chat-vleft:'+Math.max(0,Math.floor(vv?.offsetLeft||0))+'px;--chat-vtop:'+Math.max(0,Math.floor(vv?.offsetTop||0))+'px;';
 screen.classList.toggle('chat-compact',height<435);
 screen.classList.toggle('chat-very-short',height<250);
}
function showDinoChat(panel){
 const screen=$('#dinoChatScreen');layoutDinoChat();screen.hidden=false;panel.hidden=false;
}
function hideDinoChat(panel){
 if(!panel||panel.hidden)return;
 if(panel.contains(document.activeElement))document.activeElement.blur();
 panel.hidden=true;
 if($('#plazaChatOverlay').hidden&&$('#privateChatOverlay').hidden)$('#dinoChatScreen').hidden=true;
}
function syncDinoViewport(stableCommit=false){
 const tg=window.Telegram?.WebApp,editing=dinoTextControl(document.activeElement);
 const stable=validDinoHeight(tg?.viewportStableHeight),reported=validDinoHeight(tg?.viewportHeight);
 const fallback=validDinoHeight(window.innerHeight)??120;
 if(!stable&&tg?.initData&&reported&&!editing&&(stableCommit||!dinoLegacyViewport))dinoLegacyViewport=reported;
 // Telegram reports intermediate heights while its sheet moves; the game
 // and camera follow only the committed height, never the transient one.
 const height=Math.max(120,Math.floor(editing&&dinoViewportHeight?dinoViewportHeight:stable??dinoLegacyViewport??fallback));
 const root=document.documentElement;
 if(height!==dinoViewportHeight){
  dinoViewportHeight=height;root.style.setProperty('--dino-viewport',height+'px');
  $('#game')?.classList.toggle('dino-short',height<520);
 }
 const visible=Math.min(height,validDinoHeight(window.visualViewport?.height)??height,reported??height);
 root.style.setProperty('--dino-keyboard-overlap',(editing?Math.max(0,Math.floor(height-visible)):0)+'px');
 if(!$('#dinoChatScreen')?.hidden)layoutDinoChat();
}
function bindDinoViewport(){
 if(dinoViewportBound)return;dinoViewportBound=true;
 let resizeFrame=0;
 const resize=(commit=false)=>{
  syncDinoViewport(commit);
  if(resizeFrame)return;
  resizeFrame=window.requestAnimationFrame(()=>{
   resizeFrame=0;
   syncDinoCanvasSize();
  });
 };
 const observe=()=>resize();
 if(typeof ResizeObserver==='function'){const observer=new ResizeObserver(observe);observer.observe($('#scene'));}
 window.visualViewport?.addEventListener('resize',observe);
 window.visualViewport?.addEventListener('scroll',observe);
 window.addEventListener('resize',observe);
 document.addEventListener('focusin',observe);
 document.addEventListener('focusout',()=>queueMicrotask(observe));
 const tg=window.Telegram?.WebApp;
 tg?.onEvent?.('viewportChanged',state=>resize(state?.isStateStable===true));
 if(tg?.isVersionAtLeast?.('8.0')){tg.onEvent?.('deactivated',suspendProgress);tg.onEvent?.('activated',resumeProgress);}
 resize();
}
async function startGame(){
 if(gameStarted||dinoStarting||capurexRestoreBlocked)return;
 if(cloudRestorePending){toast('☁️ Recuperando tu partida de Telegram…');return;}
 void openDinoAudio();
 dinoStarting=true;
 const startButton=$('#start'),label=startButton.textContent;startButton.disabled=true;startButton.textContent='Entrando…';startButton.setAttribute('aria-busy','true');
 try{await waitForDinoBootArt();}
 finally{
  dinoStarting=false;startButton.disabled=false;startButton.textContent=label;startButton.setAttribute('aria-busy','false');
 }
 openingReunionAway=localSave?Math.max(0,Date.now()-saveTime(localSave)):0;
 careMemory=writeDinoAlbumStage(careMemory,ageInfo().stage,careCalendarDay());
 saveCreation();gameStarted=true;notePetInteraction();$('#petTitle').textContent=petName;reflectPetSex();saveProgress();
 if(capuSyncMode==='android'||readNurseryCosmetics(shelterAppearance.nursery).length||shelterAppearance.sign||owns(LUXURY_SHELTERS,shelterAppearance.type)||SHELTER_DECOR[shelterAppearance.decor]?.paid||dinoVehicle!=='scooter'||Object.keys(dinoWardrobe).length)loadShelterShop();
 $('#creation').hidden=true;$('#game').hidden=false;syncDinoOffer();
 const webApp=window.Telegram?.WebApp;syncDinoTelegramChrome(webApp,true);try{webApp?.ready?.();webApp?.expand?.();if(webApp?.isVersionAtLeast?.('7.7'))webApp.disableVerticalSwipes?.();}catch(error){console.warn('Telegram no pudo ajustar la pantalla',error);}
 bindDinoViewport();
 syncFestivalBadge();loadFestivalCalendar();fetchSharedWeather();if(!weatherTimer)weatherTimer=setInterval(()=>{if(!hiddenAt)fetchSharedWeather();},WORLD_WEATHER_POLL_MS);
 try{if(window.__dinomundoPhaserGame){window.__dinomundoPhaserGame.destroy(true);}window.__dinomundoPhaserGame=new Phaser.Game(config);bindDinoRenderProtection(window.__dinomundoPhaserGame);updateHud();}
 catch(error){
  gameStarted=false;$('#game').hidden=true;$('#creation').hidden=false;
  const status=$('#bootStatus'),retry=$('#bootRetry');
  if(status){status.hidden=false;status.textContent='No pude abrir el mundo. Tu partida no se ha borrado. Toca Reintentar.';}
  if(retry)retry.hidden=false;
  console.error('Error iniciando CapuRex',error);return;
 }
 if(capuOnlineAccount()){if(bootToFriendInbox)openFriendInbox();else if(bootToGeneralChat)openPlazaChat(false);if(bootToPublicPlaza){openSocialHub('players','publicWorldEntry');requestedPublicEntry=true;}ensureOnlineRegistration();}else onlineCount();
}
$('#start').addEventListener('click',startGame);
$('#retryDinoImage')?.addEventListener('click',retryDinoCompatibleImage);
syncDinoTelegramChrome();
window.Telegram?.WebApp?.onEvent?.('themeChanged',()=>syncDinoTelegramChrome());
window.addEventListener('online',()=>{
 if(!getReadyRexArt())warmSelectedRex();
 if(!sceneRef)return;
 const scene=sceneRef;
 // A request kicked off before Wi-Fi came back may still be settling. Rearm after it does.
 void Promise.all(npcAtlases.map(pack=>pack.promise)).then(()=>{
  if(scene===sceneRef&&npcAtlases.some(pack=>!pack.image))scene.neighborsQueued=false;
 });
 if(!rexPosesPromise)sceneRef.worldPosesQueued=false;
});

for(const event of ['pointerdown','click','input']){
 $('#game')?.addEventListener(event,()=>{
  if(gameStarted&&!hiddenAt){
   if(event==='pointerdown'&&dinoSoundEnabled&&dinoAudioContext?.state!=='running'&&performance.now()-dinoAudioGestureAt>600){
    dinoAudioGestureAt=performance.now();void openDinoAudio();
   }
   notePetInteraction();stopDinoReunion();
  }
 },{capture:true,passive:true});
}
function dinoTextControl(el){return !!el?.closest?.('input,textarea,select,[contenteditable="true"]');}
function syncDinoKeyboardCapture(){
 const k=sceneRef?.input?.keyboard;if(!k)return;
 k.resetKeys?.();
 if(dinoTextControl(document.activeElement)){k.disableGlobalCapture();resetEdgeSteering();}
 else k.enableGlobalCapture();
}
document.addEventListener('focusin',syncDinoKeyboardCapture);
document.addEventListener('focusout',()=>queueMicrotask(syncDinoKeyboardCapture));
for(const event of ['keydown','keyup'])document.addEventListener(event,e=>{
 if(dinoTextControl(e.target)&&e.key!=='Escape')e.stopPropagation();
});
window.addEventListener('keydown',event=>{
 if(gameStarted&&!hiddenAt&&(/^(Arrow| |a$|d$|Enter|Escape)/i.test(event.key)||$('#game')?.contains?.(event.target)))notePetInteraction();
});
$('#openPrivateChat')?.addEventListener('click',()=>openPrivateChat(whisperPartner));
$('#chatGoGeneral')?.addEventListener('click',()=>openPlazaChat());
$('#privateChatClose')?.addEventListener('click',closePrivateChat);
$('#privateChatTarget')?.addEventListener('change',event=>{const uid=event.target.value;chooseWhisperPartner(uid,dinoWhisperTargets().find(p=>p.uid===uid));syncWhisperTargets(true);renderWhisperChat('bottom');});
$('#privateChatText')?.addEventListener('input',event=>{
 const draft=privateThread(whisperPartner,dinoWhisperTargets().find(p=>p.uid===whisperPartner));if(!draft)return;
 draft.raw=event.target.value.slice(0,180);draft.rev++;
 if(!draft.pending){draft.status='';privateStatus('');}
 whisperTargetsAt=0;syncWhisperTargets();
});
$('#privateBlockToggle')?.addEventListener('click',togglePrivateBlock);
$('#privateChatForm')?.addEventListener('submit',event=>{event.preventDefault();sendPrivateText();});
async function openOnlineShortcut(mode){
 if(mode==='invite'){openSocialHub('invite');return;}
 if(mode==='world'){
  if(!liveRosterReady()||liveRoom!==WORLD_LIVE_REQUEST||liveMeetVisit)openSocialHub('players','publicWorldEntry');
  await requestPublicWorldEntry();return;
 }
 if(mode==='friends'){openSocialHub('players','onlinePlayersNow');return;}
 if(mode==='games'){
  renderPlazaGames();openSocialHub('players','socialGamesArea');
  if(capuOnlineAccount()){
   if(liveReplaced){liveReplaced=false;connectLive(liveRoom);}
   else if(!onlineRegistered)void ensureOnlineRegistration(true);
  }
  return;
 }
 if(!capuOnlineAccount()){$('#dinoOnlineStatus')?.click();return;}
 if(!onlineRegistered){
  const button=document.querySelector('[data-online-shortcut="'+mode+'"]');if(button?.disabled)return;
  if(button)button.disabled=true;
  const ready=await ensureOnlineRegistration(true);
  if(button)button.disabled=false;
  if(!ready){toast(registrationNeedsReopen?(capuSyncMode==='android'?'🌐 Cierra y vuelve a abrir CapuRex.':'🌐 Sesión caducada. Abre CapuRex desde el bot.'):'🌐 Aún sin conexión. El juego volverá a intentarlo.');return;}
 }
 if(liveReplaced){liveReplaced=false;connectLive(liveRoom);}
 if(mode==='chat'){openPlazaChat();return;}
 openSocialHub('players','publicWorldEntry');
}
document.querySelectorAll('[data-online-shortcut]').forEach(button=>button.addEventListener('click',()=>openOnlineShortcut(button.dataset.onlineShortcut)));
$('#plotLeaveNote')?.addEventListener('click',openGuestNote);$('#closePlotGuest')?.addEventListener('click',closeGuestNote);
document.querySelectorAll('[data-guest-note]').forEach(button=>button.addEventListener('click',()=>sendGuestNote(button.dataset.guestNote)));
$('#plotPublicExit')?.addEventListener('click',()=>connectLive());
$('#liveVisitPrank')?.addEventListener('click',()=>confirmPlotPrank('scare'));
$('#plotMess')?.addEventListener('click',()=>confirmPlotPrank('mess'));$('#plotScare')?.addEventListener('click',()=>confirmPlotPrank('scare'));
$('#weather').addEventListener('click',showWorldWeather);$('#home').addEventListener('click',useHomeButton);
$('#streetMailboxOpen')?.addEventListener('click',openStreetMailbox);
$('#streetMailboxClose')?.addEventListener('click',closeStreetMailbox);
$('#streetMailboxForm')?.addEventListener('submit',e=>{e.preventDefault();sendStreetAction('note');});
$('#streetVisit')?.addEventListener('click',()=>useStreetDoor(streetNearbyHouse(),neighborhood));
$('#doorVisitGift')?.addEventListener('click',openStreetMailbox);
$('#streetGift')?.addEventListener('click',()=>sendStreetAction('gift'));
$('#streetApple')?.addEventListener('click',()=>sendStreetAction('apple'));

// El salto es automático al cruzar el riachuelo; no hay botón dedicado.
const DINO_WAKE_MS=1010;
function wakeUp(animate=false){
 const wasSleeping=isSleeping,scene=sceneRef;isSleeping=false;
 if(homeInside)markDinoPlacement();
 lastActivity='awake';$('#rest').textContent='🌙 Dormir';const quick=$('#quickWake');if(quick)quick.hidden=true;
 if(player){player.clearTint();player.setAngle(0);player.setScale(1.05*ageInfo().scale);}
 if(animate&&wasSleeping&&homeInside&&player?.active&&scene?.anims?.exists('dino-wake')&&
    !petLife.sick&&!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches){
  stopDinoReunion(scene);scene.greetingUntil=0;scene.greetingPending=false;scene.petComfortAt=null;
  nextBlinkAt=scene.time.now+5000;specialAnim='dino-wake';specialAnimUntil=Date.now()+DINO_WAKE_MS;
  player.anims.play('dino-wake',true);
 }
 if(wasSleeping)toast('☀️ ¡A despertar, '+petName+'!');
 saveProgress();
}

let onlineMealPending=null,onlineMealBusy=false;
function applyAppleMeal(receipt=null){
 if(receipt&&appliedGameMeals.includes(receipt))return;
 if(receipt)appliedGameMeals=[...appliedGameMeals,receipt].slice(-36);
 nextPottyAt=Math.min(nextPottyAt,Date.now()+20*60000);
 meters.hunger=Math.min(100,meters.hunger+32);meters.happiness=Math.min(100,meters.happiness+5);
 startDinoMealVisual(sceneRef);
 rememberPetCare('eat');refreshMood();updateHud();saveProgress();toast('😋 '+petName+' se come una manzana.');
}
async function eatOnlineApple(){
 if(onlineMealBusy)return;
 onlineMealBusy=true;
 const eat=$('#eat');if(eat)eat.disabled=true;
 try{
  try{onlineMealPending??=sessionStorage.getItem('dino-game-pending-meal');}catch(_){}
  if(!onlineMealPending){onlineMealPending=crypto.randomUUID();try{sessionStorage.setItem('dino-game-pending-meal',onlineMealPending);}catch(_){}}
  const res=await fetch('/api/game/meal',{method:'POST',headers:apiHeaders(),body:JSON.stringify({request:onlineMealPending})});
  const result=await res.json().catch(()=>({}));
  if(res.ok&&result.wallet){walletBalance=result.wallet;walletFresh=true;applyAppleMeal(onlineMealPending);}
  else if(res.status>=400&&res.status<500){toast(result.error||'No se pudo usar una manzana de tu mochila.');}
  else throw Error('Mochila no disponible');
  onlineMealPending=null;try{sessionStorage.removeItem('dino-game-pending-meal');}catch(_){}
 }catch(_){toast('🔄 No se pudo confirmar. Pulsa Comer para reintentar sin gastar otra manzana.');}
 finally{onlineMealBusy=false;if(eat)eat.disabled=false;}
}

function cancelDinoBedWalk(scene){
 if(scene?.bedWalk){scene.bedWalk.stop();scene.bedWalk=null;}
 if(scene)scene.accompaniedBedWalk=false;
}
function beginDinoSleep(room,accompanied=false){
 if(!room||!player?.active||!homeInside||room.bedWalk||isSleeping)return;
 clearDinoOffer();stopRainTogether(room);stopDinoReunion(room);
 setMapRoute(null);touchDirection=0;resetEdgeSteering();autoWalkDirection=0;specialAnim='';
 room.petComfortAt=null;room.greetingPending=false;room.greetingUntil=0;
 const distance=Math.abs(player.x-roomFixedX('bed'));
 player.setVelocity(0,0);player.setFlipX(player.x>roomFixedX('bed'));
 if(distance>9)player.anims.play('dino-walk',true);
 room.accompaniedBedWalk=accompanied;
 room.bedWalk=room.tweens.add({targets:player,x:roomFixedX('bed'),duration:Math.min(1900,Math.max(240,distance*6)),ease:'Sine.easeInOut',
  onComplete:()=>{
   room.bedWalk=null;room.accompaniedBedWalk=false;
   if(!player?.active||!homeInside||sceneRef!==room)return;
   player.body?.reset(roomFixedX('bed'),player.y);isSleeping=true;lastActivity='sleep';markDinoPlacement();
   if(player.anims?.exists('dino-sleep'))player.anims.play('dino-sleep',true);
   playDinoSound('bedRustle');
   $('#rest').textContent='☀️ Despertar';player.setVelocity(0,0);player.setTint(0xb7c9bd);player.setAngle(0);
   rememberPetCare('sleep');toast(accompanied?'🌙 «Buenas noches». '+petName+' se acurruca y se duerme.':'🌙 '+petName+' se acomoda en su cama y se duerme.');saveProgress();
  }});
}
const DINO_THERMAL_PROP_MS=2350;
function stopDinoThermalProp(scene=sceneRef){
 const prop=scene?.thermalProp;if(!prop)return;
 scene.thermalProp=null;prop.fx.destroy();
 if(prop.sound){
  try{const t=dinoAudioContext.currentTime;prop.sound.volume.gain.setTargetAtTime(0,t,.016);prop.sound.voice.stop(t+.075);}catch(_){}
 }
}
function startDinoThermalProp(scene,kind){
 if(!scene||!player?.active)return;
 stopDinoThermalProp(scene);
 const view=scene.cameras.main.worldView,indoors=homeInside;
 const left=indoors?Math.max(view.left+36,ROOM_LIMITS.left+33):view.left+36;
 const right=indoors?Math.min(view.right-36,ROOM_LIMITS.right-33):view.right-36;
 const fit=x=>Math.max(left,Math.min(right,x));
 const wet=x=>!indoors&&(lakeFootContact(x,GROUND_Y)||(x>=RIVER_LEFT&&x<=RIVER_RIGHT));
 const candidates=[fit(player.x-103),fit(player.x+103)];
 const score=x=>Math.min(103,Math.abs(x-player.x))-(kind==='warm'&&wet(x)?35:0);
 const x=score(candidates[1])>=score(candidates[0])?candidates[1]:candidates[0];
 const y=indoors?Math.max(ROOM_FLOOR_Y+17,Math.min(ROOM_LIMITS.bottom-8,player.body?.bottom??430)):wet(x)?(lakeFootContact(x,GROUND_Y)?LAKE_SURFACE_Y:RIVER_WATER_Y):GROUND_Y+worldPetLane(x,!!plotReturn);
 const fx=scene.add.graphics({x,y}).setDepth(DINO_FRONT_DEPTH+.26).setName(kind==='warm'?'dino-campfire':'dino-fan');
 scene.thermalProp={kind,fx,indoors,brazier:indoors||wet(x),direction:Math.sign(player.x-x)||1,at:scene.time.now};
 paintDinoThermalProp(scene,scene.time.now);
 if(scene.thermalProp)scene.thermalProp.sound=playDinoSound(kind==='warm'?'fireCrackle':'fanBreeze','trail',indoors?.85:1);
}
function paintDinoThermalProp(scene,time){
 const prop=scene.thermalProp;if(!prop)return;
 const elapsed=Math.max(0,time-prop.at);
 if(elapsed>=DINO_THERMAL_PROP_MS||prop.indoors!==homeInside){stopDinoThermalProp(scene);return;}
 const g=prop.fx,quiet=reduceWindMotion(scene);
 g.clear();g.setAlpha(Math.min(1,(DINO_THERMAL_PROP_MS-elapsed)/425));
 g.fillStyle(0x263839,.27);g.fillEllipse(0,0,66,14);
 if(prop.kind==='warm'){
  const base=prop.brazier?-15:-5,phase=quiet?0:elapsed/91,sway=Math.sin(phase)*4;
  g.fillStyle(0xf8a541,.10);g.fillEllipse(0,base-23,100,77);
  g.fillStyle(0xffbf55,.15);g.fillEllipse(0,base-17,75,56);
  if(prop.brazier){
   g.lineStyle(4,0x535553,1);g.lineBetween(-19,-11,-13,1);g.lineBetween(19,-11,13,1);
   g.fillStyle(0x574e44,1);g.fillRoundedRect(-24,-20,48,13,6);
   g.fillStyle(0x9c8170,1);g.fillEllipse(0,-19,54,10);
   g.fillStyle(0x483a32,1);g.fillEllipse(0,-19,43,6);
  }else{
   for(let i=0;i<7;i++){
    const a=i/7*2*Math.PI,x=Math.cos(a)*25,y=Math.sin(a)*8-3;
    g.fillStyle(i%2?0x776b5c:0x9b8a73,1);g.fillEllipse(x,y,15,9);
    g.fillStyle(0xd0b698,.65);g.fillEllipse(x-1,y-2,9,3);
   }
   g.lineStyle(7,0x684031,1);g.lineBetween(-17,-9,16,-3);g.lineBetween(-16,-3,15,-9);
   g.lineStyle(2,0xa96c43,1);g.lineBetween(-15,-10,13,-5);
  }
  g.fillStyle(0xe86a39,1);g.fillEllipse(0,base-10,46,23);
  g.fillTriangle(-22,base-9,-8+sway,base-42,2,base-11);
  g.fillTriangle(-12,base-10,sway,base-52-3*Math.cos(phase),22,base-9);
  g.fillStyle(0xffb547,1);g.fillEllipse(1,base-11,28,21);
  g.fillTriangle(-11,base-11,6+sway,base-39,15,base-11);
  g.fillStyle(0xffedac,1);g.fillEllipse(1,base-9,15,14);
  g.fillTriangle(-5,base-8,1+sway*.5,base-26,9,base-8);
  if(!quiet)for(let i=0;i<5;i++){
   const lift=((elapsed/580+i*.19)%1),x=Math.sin(lift*5+i)*19,y=base-27-lift*48;
   g.fillStyle(i%2?0xffdb72:0xf88c51,.85*(1-lift));g.fillCircle(x,y,1.3+(1-lift)*1.3);
  }
 }else{
  const a=quiet?.65:elapsed/58;
  g.fillStyle(0x3e625d,1);g.fillRoundedRect(-25,-8,50,9,4);g.fillRoundedRect(-4,-39,8,35,3);
  g.fillStyle(0x274445,1);g.fillCircle(0,-46,26);
  g.fillStyle(0x6aada3,1);g.fillCircle(0,-46,22);
  for(let i=0;i<3;i++){
   const angle=a+i*2*Math.PI/3,dx=Math.cos(angle),dy=Math.sin(angle);
   g.fillStyle(0xd5eee6,1);
   g.fillTriangle(dx*3,-46+dy*3,dx*19-dy*5,-46+dy*19+dx*5,dx*12+dy*9,-46+dy*12-dx*9);
  }
  g.lineStyle(1,0x345d5d,.74);g.strokeCircle(0,-46,12);g.strokeCircle(0,-46,18);
  g.lineBetween(-19,-46,19,-46);g.lineBetween(0,-65,0,-27);
  g.lineStyle(2,0xaedbd1,1);g.strokeCircle(0,-46,23);
  g.fillStyle(0x355d5e,1);g.fillCircle(0,-46,4);
  for(let i=0;i<3;i++){
   const p=quiet?.25+i*.13:((elapsed/560+i*.29)%1),start=prop.direction*(26+p*86),yy=-58+i*12+Math.sin(p*4)*4;
   g.lineStyle(2.2,0xc0ebe4,.8*Math.sin(p*Math.PI));g.lineBetween(start,yy,start+prop.direction*(15-i*2),yy-2);
  }
 }
}

function performAction(kind,touchStroke=false,touchHand=0){
 if(!player||!sceneRef||decorMode())return;
 closeDinoWish();
 if(neighborhood)stopStreetBall(neighborhood);
 stopRoomSofa();notePetInteraction();
 const thermalCare=kind==='warm'||kind==='cool';
 if(thermalCare&&lastThermalStatus!==(kind==='warm'?'cold':'hot')){
  toast(lastThermalStatus==='unknown'?'🌡️ Todavía no sé cómo me afecta el clima.':kind==='warm'?'🧣 '+petName+' no necesita calor ahora.':'🧊 '+petName+' no necesita frío ahora.');
  return;
 }
 stopHillRace(sceneRef);
 stopLakeStone(sceneRef);stopFireflyWatch(sceneRef);
 if((sceneRef.bowlSip||['bowl','fountain'].includes(sceneRef.dinoPlanMotion?.kind))&&kind==='drink')return;
 if(sceneRef.washRitual&&kind==='wash')return;
 if(sceneRef.mealVisual&&kind==='eat')return;
 stopDinoMealVisual(sceneRef);stopDinoBowl(sceneRef);stopDinoWash(sceneRef);
 if(specialAnim==='dino-wake')specialAnim='';
 stopRainTogether(sceneRef);
 if(kind==='sleep'&&sceneRef.bedWalk){cancelDinoBedWalk(sceneRef);wakeUp();return;}
 if(sceneRef.bedWalk){toast('🌙 Dino va hacia su cama. Puedes tocar Dormir otra vez para pararlo.');return;}
 if(kind==='play'&&!homeInside&&!plotReturn&&closestGameNeighbor(npcs,player.x,185)){if(isSleeping)wakeUp();startNeighborGame('play');return;}
 cancelNeighborGame();
 lastActivity=kind;
 if(isSleeping){if(kind==='sleep'){wakeUp(true);return;}wakeUp();}
 if(actionLock&&lastCareCommand===kind)return;
 actionLock=true;lastCareCommand=kind;clearTimeout(careUnlockTimer);
 careUnlockTimer=setTimeout(()=>{actionLock=false;lastCareCommand='';},420);
 const x=player.x,nearRiver=x>3930&&x<4300,nearLake=x>530&&x<1170,streetWater=streetLandmarkNear(neighborhood,logicalRoadX(x))?.kind==='water';
 if(kind==='pet'){
   const now=Date.now(),recent=now<comfortUntil;comfortUntil=now+5200;
   if(!recent)meters.happiness=Math.min(100,meters.happiness+9);
   if(!petLife.sick&&!specialAnim){sceneRef.petComfortAt=now;sceneRef.petComfortStroke=touchStroke;sceneRef.petComfortHand=touchHand;sceneRef.greetingUntil=0;sceneRef.greetingPending=false;}
   showPetThought('💚');playDinoSound('pet');noteFirstWalk(FIRST_WALK_PET);
 }else if(thermalCare){
   const warming=kind==='warm';
   // Relieve discomfort without pushing the pet to the opposite extreme.
   petThermal.load*=.18;
   petThermal.reliefUntil=Date.now()+DINO_THERMAL_RELIEF_MS;
   updateThermalStatus(0,false,true);
   beginCareBeat(750);
   specialAnim='dino-idle';specialAnimUntil=Date.now()+750;
   startDinoThermalProp(sceneRef,kind);
   toast(warming?'🔥 '+petName+' entra en calor.':'🌬️ '+petName+' se refresca.');
 }else if(kind==='medicine'){
   if(!petLife.sick||petLife.treated)return;
   beginCareBeat(900);petLife.treated=true;petLife.remedy=34;petLife.strain=Math.min(62,petLife.strain);
   specialAnim='dino-drink';specialAnimUntil=Date.now()+900;showPetThought('🤍');
   toast('🤍 '+petName+' está recuperándose. Descansar en casa le ayuda.');
 }else if(kind==='eat'){
   if(onlineRegistered){eatOnlineApple();return;}
   if(inventory<1){toast('🎒 No tienes comida. Recoge manzanas por el valle.');return;}
   inventory--;applyAppleMeal();return;
 }else if(kind==='drink'){
   if(homeInside){startDinoBowl(sceneRef);return;}
   if(!plotReturn&&onSharedPlaza(x)){startDinoFountain(sceneRef);return;}
   if(!nearRiver&&!nearLake&&!homeInside&&!streetWater){openWaterChoice();return;}
   meters.thirst=Math.min(100,meters.thirst+42);meters.energy=Math.min(100,meters.energy+4);animateAction('drink');
   const drinkingScene=sceneRef,drinkEnd=specialAnimUntil;
   for(const delay of [240,610])drinkingScene.time.delayedCall(delay,()=>{
    if(sceneRef===drinkingScene&&!hiddenAt&&!isSleeping&&specialAnim==='dino-drink'&&specialAnimUntil===drinkEnd)playDinoSound('sip','trail',.87);
   });
   if(nearLake){for(let i=0;i<5;i++){const drop=sceneRef.add.circle(player.x+(Math.random()-.5)*24,GROUND_Y+8,3,0xc9f7ff,.9).setDepth(7);sceneRef.tweens.add({targets:drop,y:drop.y-12,alpha:0,scale:.4,duration:420+Math.random()*180,onComplete:()=>drop.destroy()});}}
   toast(streetWater?'💧 '+petName+' bebe en la fuente del Parque del Agua.':homeInside?'🥣 '+petName+' bebe de su cuenco en casa.':nearLake?'🏞️ '+petName+' se acerca a la orilla y bebe del lago.':'💧 '+petName+' bebe agua fresca del riachuelo.');
 }else if(kind==='wash'){
   if(!nearRiver&&!nearLake&&!homeInside){toast('🫧 Acércate al Lago de los Juncos, al riachuelo o vuelve a casa para bañarte.');return;}
   if(plotReturn)return;
   beginDinoWash(sceneRef,homeInside?'home':nearLake?'lake':'river');return;
 }else if(kind==='play'){
   meters.happiness=Math.min(100,meters.happiness+(homeInside?22:30));meters.energy=Math.max(0,meters.energy-(homeInside?5:8));if(liveSocket?.readyState===1)liveSocket.send(JSON.stringify({type:'emote',action:'dance'}));
   animateAction('play');player.setTint(0xffd5ec);sceneRef.time.delayedCall(500,()=>player?.clearTint());toast(homeInside?'🧸 ¡'+petName+' juega con su juguete en casa!':'🎾 '+petName+' juega en el camino. Acércate a un vecino para jugar juntos.');
 }else if(kind==='sleep'){
   if(!homeInside){toast('🏡 Para descansar bien, entra primero en tu casa.');return;}
   beginDinoSleep(sceneRef);return;
 }
 rememberPetCare(kind);refreshMood();updateHud();saveProgress();
}

function broadcastTrick(action, text){
 if(liveSocket?.readyState===1)liveSocket.send(JSON.stringify({type:'emote',action}));

}
function sendLiveEmote(action, extra={}){if(liveSocket?.readyState===1)liveSocket.send(JSON.stringify(Object.assign({type:'emote',action},extra)));}
function challengePlayer(){if(!player||liveSocket?.readyState!==1){toast('🌐 Conéctate a la plaza online para retar a alguien.');return;}if(!Object.keys(peerSprites).length){toast('🦕 Espera a que entre otro jugador en la plaza.');return;}outgoingChallenge=Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,10);sendLiveEmote('challenge',{challengeId:outgoingChallenge});toast('🤝 ¡Reto abierto en la plaza! Cuando alguien lo acepte, jugaréis juntos.');}
function ensureSoccerBallTexture(scene){
 if(scene.textures.exists('soccer-ball'))return;
 const texture=scene.textures.createCanvas('soccer-ball',40,40),ctx=texture.getContext();
 const circle=(x,y,r)=>{ctx.beginPath();ctx.arc(x,y,r,0,Math.PI*2);};
 // Draw on a tiny offscreen context, never through Phaser's shared Graphics renderer.
 circle(20,20,18);ctx.fillStyle='#fffdf4';ctx.fill();
 ctx.lineWidth=3;ctx.strokeStyle='#173b58';ctx.stroke();
 ctx.fillStyle='#183f69';ctx.beginPath();ctx.moveTo(20,9);ctx.lineTo(27,14);ctx.lineTo(24,22);ctx.lineTo(16,22);ctx.lineTo(13,14);ctx.closePath();ctx.fill();
 for(const [x,y] of [[7,9],[32,9],[8,30],[31,31]]){circle(x,y,3.4);ctx.fill();}
 circle(20,20,13);ctx.lineWidth=1.5;ctx.strokeStyle='#9ba9ad';ctx.stroke();
 texture.refresh();
}
function createVisibleBall(x,y){
 const scene=sceneRef;
 const ball=scene.add.image(x,y,'soccer-ball').setDisplaySize(58,58).setDepth(10000).setScrollFactor(1).setVisible(true).setAlpha(1);
 const balls=scene.activeSoccerBalls??=new Set();balls.add(ball);
 ball.once('destroy',()=>{
  balls.delete(ball);
  if(!balls.size&&scene===sceneRef&&scene.rexRefreshAfterBall&&!hiddenAt)applyDinoArtWhenReady();
 });
 return ball;
}
const NEIGHBOR_GAMES={
 play:{duration:2750,pulses:[160,800,1440,2080]},
 ball:{duration:3100,pulses:[180,850,1520,2190]},
 muck:{duration:1150,pulses:[610]},
 tease:{duration:1050,pulses:[470]}
};
function closestGameNeighbor(roster,x,reach){
 return roster.filter(n=>n.obj?.active&&Math.abs(n.obj.x-x)<=reach)
  .sort((a,b)=>Math.abs(a.obj.x-x)-Math.abs(b.obj.x-x))[0]??null;
}
function neighborGameArc(start,end,t,lift){const f=Math.max(0,Math.min(1,t));return {x:start.x+(end.x-start.x)*f,y:start.y+(end.y-start.y)*f-Math.sin(Math.PI*f)*lift};}
function npcGameAnimation(n,pose){
 const base=n.spriteKey??n.key,key=base+'-'+pose,fallback=base+'-idle';
 n.obj.anims.play(n.obj.anims.exists(key)?key:fallback,true);
}
function showNeighborFeeling(scene,n,icon){
 const chip=scene.add.text(n.obj.x,n.obj.y-87,icon,{fontSize:'25px',stroke:'#fff8e6',strokeThickness:3}).setOrigin(.5).setDepth(16);
 scene.tweens.add({targets:chip,y:chip.y-28,alpha:0,duration:1080,ease:'Sine.easeOut',onComplete:()=>chip.destroy()});
}
function muckProp(scene,x,y){
 const g=scene.add.graphics().setPosition(x,y).setDepth(13);
 g.fillStyle(0x513328);g.fillEllipse(0,4,25,11);
 g.fillStyle(0x86513a);g.fillEllipse(-1,1,24,12);g.fillEllipse(3,-5,18,11);
 g.fillStyle(0xa67247);g.fillEllipse(-2,-9,12,9);g.fillCircle(0,-13,4);
 g.fillStyle(0xc89361);g.fillEllipse(-4,-10,5,2);
 return g;
}
function cancelNeighborGame(scene=sceneRef){if(scene)scene.pendingNeighborGame=null;finishNeighborGame(scene,false);}
function finishNeighborGame(scene,completed){
 const game=scene?.neighborGame;if(!game)return;
 scene.neighborGame=null;
 const {n,kind}=game;game.prop?.destroy();n.joinedGame=false;
 if(n.obj?.active){n.obj.setY(game.ny);n.obj.setAngle(0);n.obj.setVelocityX(0);n.obj.clearTint();if(!n.local)n.x=n.obj.x;}
 scene.careBeatUntil=0;specialAnim='';specialAnimUntil=0;
 n.nextThink=0;
 if(!completed)return;
 if(kind==='ball'||kind==='play'){
  n.fun=Math.min(1,(n.fun??.55)+.23);n.energy=Math.max(.16,n.energy-.06);
  meters.happiness=Math.min(100,meters.happiness+(kind==='ball'?21:24));meters.energy=Math.max(0,meters.energy-(kind==='ball'?5:7));
  specialAnim='dino-happy';specialAnimUntil=Date.now()+1050;showPetThought('💚');showNeighborFeeling(scene,n,'💚');
  dinoNeighborMemory=recordDinoNeighborRound(dinoNeighborMemory,n.name,kind);
  n.sharedGame=dinoNeighborMemory[n.name];n.sharedGreetingShown=false;
  valleyRecordGame(n.name,kind);finishValleyChoice('meet-'+n.name.toLowerCase());
  speakNeighbor(n,'gameWin');toast(kind==='ball'?'⚽ '+petName+' y '+n.name+' han jugado a pasarse la pelota.':'🎾 '+petName+' y '+n.name+' se divierten imitando sus saltos.');
  rememberPetCare(kind,Date.now(),n.name);n.arrived=true;n.intent='idle';n.target=n.obj.x;n.replanAt=scene.time.now+4300;
 }else{
  n.fun=Math.max(.12,(n.fun??.55)-(kind==='muck'?.19:.12));n.noPrankUntil=scene.time.now+26000;
  speakNeighbor(n,kind);showNeighborFeeling(scene,n,'😒');
  const retreat=Math.sign(n.obj.x-player.x)||1;
  n.target=Math.max(n.range[0],Math.min(n.range[1],n.obj.x+retreat*125));n.intent='explore';n.arrived=false;n.replanAt=scene.time.now+5300;
 }
 refreshMood();updateHud();saveProgress();
}
function startNeighborGame(kind,n=null){
 if(!Object.hasOwn(NEIGHBOR_GAMES,kind))return false;
 stopHillRace();
 if(plotReturn){toast('🎮 En esta Tierra puedes jugar con las mascotas conectadas.');return;}
 if(!player?.active||!sceneRef||homeInside||isSleeping||sceneRef.bedWalk)return false;
 const scene=sceneRef;
 if(scene.neighborGame)return true;
 const prank=kind==='muck'||kind==='tease';
 n=n??closestGameNeighbor(npcs,player.x,kind==='ball'?245:185);
 if(!n){toast('🦕 Acércate a un vecino para '+(kind==='muck'?'gastarle una broma':kind==='tease'?'gastarle una broma':'jugar')+'.');return false;}
 if(prank&&scene.time.now<(n.noPrankUntil??0)){speakNeighbor(n,'boundary');return false;}
 if(!player.body?.blocked.down){scene.pendingNeighborGame={kind,n,until:scene.time.now+1600};return true;}
 scene.pendingNeighborGame=null;
 const spec=NEIGHBOR_GAMES[kind],dir=Math.sign(n.obj.x-player.x)||1;
 const start={x:player.x+dir*25,y:GROUND_Y-24+dinoForegroundY()},end={x:n.obj.x-dir*25,y:GROUND_Y-24};
 let prop=null;if(kind==='ball')prop=createVisibleBall(start.x,start.y).setDisplaySize(29,29);else if(kind==='muck')prop=muckProp(scene,start.x,player.y-28+dinoForegroundY());
 removeScooter(scene);beginCareBeat(spec.duration+220);scene.jumpBufferedUntil=-Infinity;
 player.setFlipX(dir<0);n.obj.setFlipX(dir>0);n.obj.setVelocityX(0);n.joinedGame=true;
 npcGameAnimation(n,'idle');
 scene.neighborGame={kind,n,spec,dir,start,end,ny:n.obj.y,at:scene.time.now,pulse:0,lastPulse:-Infinity,prop};
 if(!prank)speakNeighbor(n,'play');
 if(kind==='tease')playDinoSocialCue('tease');
 return true;
}
function updateNeighborGame(scene,time,steer){
 const pending=scene.pendingNeighborGame;
 if(pending){
  if(steer||homeInside||time>pending.until||!pending.n.obj?.active||Math.abs(pending.n.obj.x-player.x)>248)scene.pendingNeighborGame=null;
  else if(player.body?.blocked.down){scene.pendingNeighborGame=null;startNeighborGame(pending.kind,pending.n);}
 }
 const game=scene.neighborGame;if(!game)return;
 const {kind,n,spec,dir,start,end,ny,prop}=game;
 if(steer||homeInside||!n.obj?.active){cancelNeighborGame(scene);return;}
 const elapsed=Math.max(0,time-game.at);
 if(elapsed>=spec.duration){finishNeighborGame(scene,true);return;}
 const previousPulse=game.pulse;
 while(game.pulse<spec.pulses.length&&elapsed>=spec.pulses[game.pulse]){
  const index=game.pulse++;
  game.lastPulse=spec.pulses[index];
  if(kind==='play'){
   if(index%2===0&&player.body?.blocked.down)player.setVelocityY(-302);
   if(index%2===1)npcGameAnimation(n,'talk');
  }else if(kind==='ball'){
   if(index%2===0){specialAnim='dino-play';specialAnimUntil=Date.now()+540;}
   else npcGameAnimation(n,'graze');
  }else{
   npcGameAnimation(n,'talk');
   if(kind==='muck'){prop?.setVisible(false);playDinoSound('muckPlof');scene.createPickupSpark(n.obj.x,n.obj.y-20,0xa47250);n.obj.setTint(0xdbb395);}
  }
 }
 if(kind==='play'&&game.pulse>0&&game.pulse%2===0){
  const u=Math.min(1,(elapsed-game.lastPulse)/440);
  n.obj.setY(ny-Math.sin(Math.PI*u)*33);
 }else if(kind==='ball'){
  if(game.pulse>previousPulse)playDinoSound('ballTap','trail',game.pulse===1?1:.79);
  if(!game.finalBallTap&&elapsed>=spec.pulses.at(-1)+670){game.finalBallTap=true;playDinoSound('ballTap','trail',.69);}
  const i=Math.max(0,game.pulse-1),u=Math.max(0,Math.min(1,(elapsed-spec.pulses[i])/670));
  const point=neighborGameArc(i%2===0?start:end,i%2===0?end:start,u,18+(i%2)*8);
  prop.setPosition(point.x,point.y).setAngle((i%2===0?1:-1)*dir*u*305);
  if(i%2===1)n.obj.setAngle(-dir*Math.sin(Math.PI*Math.min(1,u*2))*7);
 }else if(kind==='muck'&&elapsed<610){
  const point=neighborGameArc({x:start.x,y:player.y-28+dinoForegroundY()},{x:n.obj.x,y:ny-17},(elapsed-80)/530,58);
  prop.setPosition(point.x,point.y);
 }else if((kind==='tease'||kind==='muck')&&game.pulse){
  const u=Math.min(1,(elapsed-game.lastPulse)/410);
  n.obj.setAngle(dir*Math.sin(Math.PI*u)*10);n.obj.setY(ny-Math.sin(Math.PI*u)*12);
 }
 if((kind==='muck'||kind==='tease')&&elapsed<430){specialAnim=kind==='muck'?'dino-play':'dino-dance';specialAnimUntil=Date.now()+100;}
}
function startCoopPlay(friendName){
 if(!player||!sceneRef)return;
 $('#acceptChallenge').hidden=true;pendingChallenge=null;
 const x=player.x,y=player.y-52+dinoForegroundY();
 const ball=createVisibleBall(x+35,y);playDinoSound('ballTap');
 sceneRef.tweens.add({targets:ball,x:x+240,y:y-30,duration:900,ease:'Sine.easeInOut',yoyo:true,onYoyo:()=>{ball.setTint(0xffd65c);playDinoSound('ballTap','trail',.76);},onComplete:()=>{ball.destroy();playDinoSound('ballTap','trail',.68);showPetThought('⚽');rememberPetCare('ball');saveProgress();toast('🎉 ¡Partido amistoso con '+friendName+'!');sendLiveEmote('goal');}});
 specialAnim='dino-dance';specialAnimUntil=Date.now()+1800;player.anims.play('dino-dance',true);
 sceneRef.tweens.add({targets:player,angle:8,duration:160,yoyo:true,repeat:5,onComplete:()=>player?.setAngle(0)});
 meters.happiness=Math.min(100,meters.happiness+12);meters.energy=Math.max(0,meters.energy-4);updateHud();saveProgress();
}
const MAP_ROUTE_LEFT=105,MAP_ROUTE_RIGHT=13920;
// Build the map from the same landmark list used to paint the neighborhood.
const DINO_ROAD_DESTINATIONS=['left','right'].flatMap(side=>[
 {key:'road-'+side,x:roadX(side,150),side},
 ...STREET_LANDMARKS[side].map(spot=>({key:'road-'+side+'-'+spot.kind,x:roadX(side,spot.x),side}))
].map(place=>{const [icon,title]=DINO_TRAVEL_BOOK[place.key];return {...place,icon,title,reach:30};}));
const MAP_EXTENT_LEFT=roadX('left',2160),MAP_EXTENT_WIDTH=WORLD_W-MAP_EXTENT_LEFT+2160;
function mapZoneForRoad(x){
 const side=roadSide(x),point=side&&streetLandmarkNear(sceneRef?.streetSides?.[side]??{side},x,180);
 const key=side?'road-'+side+(point?'-'+point.kind:''):null;
 if(!key)return null;
 const [icon,title]=DINO_TRAVEL_BOOK[key];
 return {key,label:icon+' '+title};
}
const DINO_DESTINATIONS=[
 {key:'valley',x:265,title:'Valle Verde'},{key:'lake',x:850,title:'Lago de los Juncos'},
 {key:'hills',x:2850,title:'Colinas Doradas'},{key:'shared-plaza',x:SHARED_PLAZA_MID,title:'Plaza del Valle'},{key:'river',x:3910,reach:7,title:'Riachuelo'},
 {key:'forest',x:6420,title:'Bosque Antiguo'},{key:'canyon',x:FOSSIL_DIG_X,title:'Cañón Rojo'},
 {key:'lookout',x:VOLCANO_LOOKOUT_X,title:'Mirador del Volcán'},
 {key:'lava',x:LAVA_OBSIDIAN_X-58,title:'Cueva de Lava'},
 {key:'caves',x:CAVE_MEMORY_X-58,title:'Grutas Cristalinas'},
 ...DINO_ROAD_DESTINATIONS
];
// Routes to activities target dry, playable spots, not the general map markers.
const DINO_MAP_GUIDE=[
 {key:'herd',icon:'🦕',memory:'albumHerd',x:LAKE_HERD_WATCH_X,reach:20,area:'Lago de los Juncos',title:'Mirar la manada',hint:'Acércate a la orilla este cuando no llueva',near:nearLakeHerdWatch,min:[20,20,20],ready:s=>!s.lakeHerdWatch&&s.time.now>=(s.nextLakeHerdWatch??0)&&canWatchLakeHerd(s),start:startLakeHerdWatch},
 {key:'stones',memory:'albumLakeStone',x:465,reach:12,area:'Orilla del Lago de los Juncos',title:'Piedras saltarinas',hint:'De día y sin lluvia ni viento fuerte',near:x=>!!lakeStoneDirection(x),min:[32,30,32],ready:s=>canSkipLakeStone(s),start:s=>startLakeStone(s)},
 {key:'hillrace',memory:'albumLunaRace',x:2800,reach:22,area:'Colinas Doradas',title:'Carrera con Luna',hint:'Acércate a Luna de día, sin lluvia',near:x=>x>=2580&&x<=3080,min:[38,32,34],ready:s=>hillRaceNeighbor(s),start:s=>startHillRace(s)},
 {key:'fireflies',memory:'albumFirefly',x:DINO_FIREFLY_CLUSTERS[1]-65,reach:22,area:'Bosque Antiguo',title:'Mirar luciérnagas',hint:'En noches tranquilas y secas',near:x=>nearForestLights(x),min:[32,30,32],ready:s=>canWatchFireflies(s),start:s=>startFireflyWatch(s)},
 {key:'mudtracks',memory:'albumMudTrail',x:MUD_TRACK_X[0],reach:23,area:'Bosque Antiguo',title:'Huellas en el barro',hint:'Sigue las huellas cuando pase la lluvia',near:nearMudTrailStart,min:[28,28,28],ready:canStartMudTrail,start:startMudTrail},
 {key:'fossils',memory:'albumFossils',x:FOSSIL_DIG_X,reach:24,area:'Cañón Rojo',title:'Buscar fósiles',hint:'Cepilla las piedras junto a Dino',near:x=>insideFossilSite(x),min:[30,30,30],ready:s=>canSearchFossils(s),start:s=>openFossils(s)},
 {key:'obsidian',icon:'🪨',memory:'albumObsidian',x:LAVA_OBSIDIAN_X-58,reach:21,area:'Cueva de Lava',title:'Buscar obsidiana',hint:'Busca la piedra negra junto al puente',near:nearObsidian,min:[0,0,0],ready:canDiscoverObsidian,start:discoverObsidian},
 {key:'pterosaur',memory:'albumPteroTrail',x:PTERO_PERCH_X,reach:23,area:'Mirador del Volcán',title:'Seguir al pterosaurio',hint:'Busca al pterosaurio posado en la roca',near:x=>pteroNearLookout(x),min:[28,28,30],ready:canStartPteroTrail,start:startPteroTrail},
 {key:'crystals',memory:'albumCrystal',x:CAVE_MEMORY_X-58,reach:24,area:'Grutas Cristalinas',title:'Memoria de cristales',hint:'Repite el orden de las luces',near:x=>Math.abs(x-CAVE_MEMORY_X)<=114,min:[30,30,30],ready:s=>canPlayCaveMemory(s),start:s=>openCaveMemory(s,true)}
];
const DINO_MAP_ROAD_GUIDES=Object.freeze(Object.entries(ROAD_CHALLENGES).map(([id,g])=>({
 key:'challenge-'+id,roadChallenge:id,title:g.name,icon:g.icon,
 area:DINO_TRAVEL_BOOK[g.place][1],hint:g.detail
})));
let dinoGuideFilter='all';
function mapGuideEntries(){return [...DINO_MAP_GUIDE,...DINO_MAP_ROAD_GUIDES];}
function mapGuidePosition(g,scene=sceneRef){
 return g.roadChallenge?postcardTarget(ROAD_CHALLENGES[g.roadChallenge].place,scene)?.x:g.x;
}
function mapRoadGuideState(g,scene){
 if(!scene||!player?.active||plotReturn||guestShelter||liveMeetVisit)
  return {key:'wait',label:'No disponible',hint:'Vuelve a tu Tierra para jugar'};
 if(isSleeping)return {key:'wait',label:'En pausa',hint:'Despierta a Dino para jugar'};
 const spot=nearestRoadChallenge(g.roadChallenge);
 if(!spot)return {key:'route',label:'Ir →',hint:g.roadChallenge==='gym'?'Camino del este · acierta 3 de 4 saltos':g.roadChallenge==='water'?'Camino del este · conecta la fuente con la charca':'Camino del oeste · recuerda el orden de las flores'};
 if(g.roadChallenge==='gym'&&(petLife.sick||meters.energy<22||meters.thirst<22))
  return {key:'wait',label:'En pausa',hint:'Dino necesita cuidados antes de saltar'};
 return {key:'play',label:'Jugar',hint:g.hint};
}
function showMapGuideItem(filter,{distance,done,state}){
 return filter==='near'?state.key==='play'||distance<=1100:filter==='new'?!done:true;
}
function setDinoGuideFilter(filter){
 if(!['all','near','new'].includes(filter))return;
 dinoGuideFilter=filter;
 const panel=$('#dinoMapGuide');
 if(panel)delete panel.dataset.sorted;
 for(const b of $('#dinoGuideFilters')?.querySelectorAll('button[data-guide-filter]')??[])
  b.setAttribute('aria-pressed',String(b.dataset.guideFilter===filter));
 renderDinoMapGuide();
}
function mapActivityArrival(destination,title,direct=false){
 if(destination?.postcardKey){toast('📍 '+title+' · Toca «Guardar postal» en el juego.');return;}
 const key=destination?.activityKey??destination?.key;
 const road=DINO_MAP_ROAD_GUIDES.find(g=>g.key===key||ROAD_CHALLENGES[g.roadChallenge].place===key);
 const activity=road??DINO_MAP_GUIDE.find(g=>g.key===key);
 if(activity){toast('📍 '+title+' · Toca 🔽 cerca del punto para '+(road?'jugar':'empezar')+'.');return;}
 toast((direct?'📍 Has llegado a ':'🏁 Has llegado a ')+title+'.');
}

function dinoDestination(key){return DINO_DESTINATIONS.find(point=>point.key===key)??null;}
function mapAdventureDone(guide,memory){
 if(guide.roadChallenge)return !!((memory?.roadDiscoveries??0)&roadDiscoveryBit(guide.roadChallenge))||readRoadChallengeAlbum(memory?.roadChallengeAlbum).some(r=>r[1]===guide.roadChallenge);
 const day=memory?.[guide.memory];return Number.isSafeInteger(day)&&day>0;
}
function mapAdventureCount(memory){return mapGuideEntries().filter(g=>mapAdventureDone(g,memory)).length;}
function mapGuideState(guide,scene){
 if(guide.roadChallenge)return mapRoadGuideState(guide,scene);
 if(!scene||!player?.active||homeInside||plotReturn)return {key:'wait',label:'No disponible',hint:guide.hint};
 if(guide.key==='obsidian'&&careMemory.albumObsidian)return {key:'wait',label:'Guardada',hint:'Ya está en vuestro álbum'};
 const sky=activitySkyBlock(guide.key,worldSceneLight?.isDay,localWeather);
 if(!guide.near(player.x))return {key:'route',label:'Ir →',blocked:!!sky,hint:sky||({
  stones:'Buen momento para ir a la orilla',hillrace:'Buen tiempo para buscar a Luna',
  fireflies:'Ya es de noche y el tiempo está tranquilo',fossils:'Cepilla las piedras junto a Dino',crystals:'Puedes ir con cualquier clima'
 }[guide.key]??guide.hint)};
 if(sky)return {key:'wait',label:'Aún no',hint:sky};
 if(scene.scooter)return {key:'wait',label:'A pie',hint:'Baja del patinete para empezar'};
 if(guide.key==='herd'&&scene.lakeHerdWatch)return {key:'wait',label:'En marcha',hint:'Dino está mirando a los braquiosaurios'};
 if(guide.key==='pterosaur'&&scene.pteroTrail?.run)return {key:'wait',label:'En marcha',hint:'Sigue al pterosaurio hacia la izquierda'};
 if(guide.key==='mudtracks'&&scene.mudTrail?.step!=null)return {key:'wait',label:'En marcha',hint:'Toca la siguiente huella del rastro'};
 if(scene.mapRoute!=null||scene.neighborGame||scene.pendingNeighborGame||scene.hillRace||caveMemory||fossilDig||scene.fireflyWatch||scene.lakeStone||scene.bedWalk||!player.body?.blocked.down)
  return {key:'wait',label:'En pausa',hint:'Termina lo que está haciendo Dino'};
 const [energy,hunger,thirst]=guide.min;
 if(isSleeping||(petLife.sick&&guide.key!=='obsidian')||meters.energy<energy||meters.hunger<hunger||meters.thirst<thirst)
  return {key:'wait',label:'En pausa',hint:'Dino necesita cuidados antes de jugar'};
 return guide.ready(scene)?{key:'play',label:'Empezar',hint:'Ya puedes empezar'}:
  {key:'wait',label:'Aún no',hint:guide.key==='hillrace'?'Acércate a Luna cuando esté libre':guide.hint};
}
function mapGuidePriority(guide,state,distance,done){
 if(guide.key==='obsidian'&&done)return 5;
 if(state.key==='play')return 0;
 const readyRoute=state.key==='route'&&!state.blocked;
 if(readyRoute&&distance<=1100)return 1;
 if(distance<=1100)return 2;
 return readyRoute?3:4;
}
function renderDinoMapGuide(){
 const panel=$('#dinoMapGuide'),list=$('#dinoMapGuideEntries');if(!list||panel?.hidden!==false)return;
 const entries=mapGuideEntries(),count=mapAdventureCount(careMemory),total=entries.length,counter=$('#dinoGuideCount'),bar=$('#dinoGuideProgress');
 if(counter&&bar&&counter.dataset.count!==String(count)){
  counter.dataset.count=count;counter.textContent=count===total?'¡'+total+' de '+total+' aventuras completas!':count+' de '+total+' aventuras completadas';
  bar.max=total;bar.value=count;
 }
 const x=logicalRoadX()??0,items=entries.map((guide,i)=>{
  const state=mapGuideState(guide,sceneRef),distance=Math.abs(mapGuidePosition(guide)-x),done=mapAdventureDone(guide,careMemory);
  return {guide,state,distance,done,i,rank:mapGuidePriority(guide,state,distance,done)};
 });
 if(!list.children.length)for(const guide of entries){
  const button=document.createElement('button');button.type='button';button.dataset.mapGuide=guide.key;
  const icon=document.createElement('span');icon.className='map-guide-icon';icon.setAttribute('aria-hidden','true');icon.textContent=guide.icon??DINO_PLAN_LABELS[guide.key].icon;
  const text=document.createElement('span'),title=document.createElement('b'),detail=document.createElement('small'),action=document.createElement('span');
  title.className='map-guide-title';title.textContent=guide.title;action.className='map-guide-action';
  const tick=document.createElement('span');tick.className='map-guide-tick';tick.hidden=true;tick.textContent='✓';tick.setAttribute('aria-hidden','true');title.append(tick);
  text.append(title,detail);button.append(icon,text,action);list.append(button);
 }
 const buttons=new Map([...list.children].map(button=>[button.dataset.mapGuide,button]));
 // Pick the order on entry, then keep touch targets stable while the map is open.
 if(panel.dataset.sorted!=='yes'){
  const ordered=[...items].sort((a,b)=>a.rank-b.rank||a.distance-b.distance||Number(a.done)-Number(b.done)||a.i-b.i);
  for(const item of ordered)list.append(buttons.get(item.guide.key));
  panel.dataset.sorted='yes';
 }
 const note=$('#dinoGuideNearby');
 const shown=items.filter(i=>showMapGuideItem(dinoGuideFilter,i));
 const line=!shown.length?(dinoGuideFilter==='new'?'✓ Has completado todas las aventuras. Puedes repetirlas en Todas.':'No hay actividades cerca. Abre Todas para ver otros destinos.'):
  shown.some(i=>i.state.key==='play')?'📍 Puedes empezar aquí':
  homeInside?'🏠 Elige una actividad para salir hacia allí.':
  shown.some(i=>i.rank===1)?'📍 Primero, las actividades cerca de ti':
  '🧭 Elige una actividad para ir.';
 if(note&&note.textContent!==line)note.textContent=line;
 for(const item of items){
  const {guide,state,done}=item,button=buttons.get(guide.key),detail=guide.area+(state.key==='play'&&!guide.roadChallenge?'':' · '+state.hint);
  const hide=!showMapGuideItem(dinoGuideFilter,item);
  if(button.hidden!==hide)button.hidden=hide;
  const label=done&&state.key==='play'?'Repetir':state.label;
  if(button.dataset.state===state.key&&button.dataset.guideDetail===detail&&button.dataset.completed===String(done))continue;
  button.dataset.state=state.key;button.dataset.guideDetail=detail;button.dataset.completed=String(done);
  button.setAttribute('aria-disabled',String(state.key==='wait'));
  button.setAttribute('aria-label',[guide.title,done?'Ya completada':'Por descubrir',detail,label].join('. '));
  button.querySelector('.map-guide-tick').hidden=!done;
  button.querySelector('small').textContent=detail;button.lastElementChild.textContent=label;
 }
}
function selectDinoMapView(guide=false){
 $('#dinoMapDestinations')?.setAttribute('aria-pressed',String(!guide));
 $('#dinoMapActivities')?.setAttribute('aria-pressed',String(guide));
 $('#dinoMapTravel').hidden=guide;const panel=$('#dinoMapGuide');
 if(guide&&panel.hidden)delete panel.dataset.sorted;
 panel.hidden=!guide;
 renderDinoMapGuide();
}
function useDinoMapGuide(key){
 const guide=mapGuideEntries().find(entry=>entry.key===key);if(!guide)return;
 const state=mapGuideState(guide,sceneRef);
 if(guide.roadChallenge){if(state.key==='route'||state.key==='play'){closeDinoDestinations(false);goToRoadChallenge(guide.roadChallenge);}return;}
 if(state.key==='route'){travelToDinoSpot({...guide,activityKey:guide.key},guide.area);return;}
 if(state.key!=='play')return;
 closeDinoDestinations(false);
 if(dinoOffer?.kind===guide.key)clearDinoOffer();
 guide.start(sceneRef);
}
const DINO_ZONE_KEYS=new Map(DINO_DESTINATIONS.map(p=>[activeMapZone(p.x),p.key]));
function observeDinoPlace(scene,zone,time,outdoors){
 const key=outdoors?DINO_ZONE_KEYS.get(zone):null;
 if(!key||careMemory.albumPlaces?.[key]){scene.placeVisitCandidate=null;return;}
 if(scene.placeVisitCandidate?.key!==key){scene.placeVisitCandidate={key,since:time};return;}
 if(time-scene.placeVisitCandidate.since<440)return;
 const next=writeDinoPlaceVisit(careMemory,key,careCalendarDay());
 scene.placeVisitCandidate=null;
 if(next!==careMemory){careMemory=next;checkValleyChoiceProgress();renderDinoAlbum();saveProgress();}
}
function closeDinoDestinations(restoreFocus=true){
 const panel=$('#dinoDestinations');if(!panel||panel.hidden)return;
 panel.hidden=true;$('#zone')?.setAttribute('aria-expanded','false');
 if(restoreFocus)$('#zone')?.focus();syncTelegramBackButton();
}
function activeDinoMapTrip(scene){
 const target=scene?.mapRoute;if(!Number.isFinite(target)||scene.dinoPlanMotion)return null;
 const place=scene.destinationRoute;
 if(place?.x===target&&place.title)return {target,title:place.title};
 if(target===MAP_ROUTE_LEFT||target===MAP_ROUTE_RIGHT)return {target,title:target===MAP_ROUTE_LEFT?'Valle Verde':'Grutas Cristalinas'};
 return null;
}
function mapPassagePercent(x,width){
 return Math.round(Math.max(0,Math.min(1,(x-MAP_EXTENT_LEFT)/width))*1000)/10;
}
function renderDinoMapTrip(trail){
 const box=$('#dinoMapTrip'),status=$('#dinoTripStatus'),mode=$('#dinoTripMode');
 if(!box||!status||!mode||!trail)return;
 const trip=activeDinoMapTrip(homeInside||plotReturn?null:sceneRef);
 if(box.hidden===!!trip)box.hidden=!trip;
 if(trail.dataset.trip!==String(!!trip))trail.dataset.trip=String(!!trip);
 const vehicle=sceneRef?.scooter&&DINO_RIDES[sceneRef.scooter.sku];
 const line=trip?'Destino: '+trip.title:'',ride=trip?(vehicle?vehicle.icon+' En '+vehicle.label.toLowerCase():'🐾 A pie'):'';
 if(status.textContent!==line)status.textContent=line;
 if(mode.textContent!==ride)mode.textContent=ride;
 if(!Number.isFinite(player?.x))return;
 const position=mapPassagePercent(logicalRoadX(),MAP_EXTENT_WIDTH);
 if(trail.dataset.position!==String(position)){trail.dataset.position=position;trail.style.setProperty('--map-progress',position+'%');}
 if(!trip){if(trail.dataset.tripRange)trail.dataset.tripRange='';return;}
 const target=mapPassagePercent(trip.target,MAP_EXTENT_WIDTH),sig=position+':'+target;
 if(trail.dataset.tripRange===sig)return;
 trail.dataset.tripRange=sig;
 trail.style.setProperty('--trip-left',Math.min(position,target)+'%');
 trail.style.setProperty('--trip-width',Math.abs(target-position).toFixed(1)+'%');
 trail.style.setProperty('--trip-target',target+'%');
}
function stopDinoMapTrip(){
 if(!activeDinoMapTrip(sceneRef)||homeInside||plotReturn)return;
 setMapRoute(null);touchDirection=0;resetEdgeSteering();autoWalkDirection=0;autoWalkUntil=0;
 player?.setVelocityX(0);player?.setAccelerationX(0);
 renderDinoMapTrip($('#dinoDestinationTrail'));renderDinoMapGuide();$('#closeDinoDestinations')?.focus();
 toast('⏹ Viaje detenido.');
}
function publicPeerOnTrail(peer,observed,now){
 return peer?.canWhisper===true&&!Number.isFinite(peer.road)&&Number.isFinite(observed)&&now-observed<=12000&&
  Number.isFinite(peer.x)&&peer.x>=0&&peer.x<=100;
}
function mapPublicPetsByZone(peers,seen,self,now){
 const groups=new Map();
 for(const [uid,p] of Object.entries(peers)){
  if(uid===self||p?.inShelter===true||!Number.isFinite(seen.get(uid))||now-seen.get(uid)>12000)continue;
  const key=Number.isFinite(p.road)?mapZoneForRoad(p.road)?.key:
   publicPeerOnTrail(p,seen.get(uid),now)?DINO_ZONE_KEYS.get(activeMapZone(p.x/100*WORLD_W)):null;
  if(!key)continue;
  if(!groups.has(key))groups.set(key,[]);
  groups.get(key).push(String(p.name||'Una mascota').trim().slice(0,24)||'Una mascota');
 }
 for(const names of groups.values())names.sort((a,b)=>a.localeCompare(b,'es'));
 return groups;
}
function mapDestinationLabel(button){
 const count=Number(button.dataset.onlinePets)||0;
 button.setAttribute('aria-label',[button.dataset.zoneLabel,button.dataset.visited==='true'?'visitado':'por explorar',
  count?count+(count===1?' mascota online: ':' mascotas online: ')+(button.dataset.onlineNames||''):''].filter(Boolean).join(', '));
}
function renderDinoMapPresence(list){
 const note=$('#dinoMapPresence');if(!note||$('#dinoMapTravel')?.hidden)return;
 const now=performance.now(),account=capuOnlineAccount();
 const ready=account&&liveRoom===WORLD_LIVE_REQUEST&&hasPublicWorld&&liveRosterReady()&&!plotReturn;
 const mode=ready?'online':account?'pending':'offline';
 if(list.dataset.presence===mode&&now<(renderDinoMapPresence.next??0))return;
 list.dataset.presence=mode;renderDinoMapPresence.next=now+350;
 const groups=ready?mapPublicPetsByZone(livePeers,liveMapSeen,String(liveSelf),now):new Map();
 const line=ready?(groups.size?'🐾 Jugadores de tu mundo por zona pública':'🐾 No hay otras mascotas en zonas públicas ahora.'):
  account?'🐾 Presencia online no disponible.':'🐾 Conecta tu cuenta para ver a otras mascotas.';
 if(note.textContent!==line)note.textContent=line;
 for(const button of list.querySelectorAll('button[data-destination]')){
  const names=groups.get(button.dataset.destination)??[],count=names.length;
  const namesText=names.join(', ');
  if(button.dataset.onlinePets===String(count)&&button.dataset.onlineNames===namesText)continue;
  button.dataset.onlinePets=count;button.dataset.onlineNames=namesText;
  const badge=button.querySelector('.map-online-badge');badge.hidden=count===0;
  if(count)badge.textContent='🐾 '+count+' · '+namesText;
  mapDestinationLabel(button);
 }
}
function goToOwnLand(){
 if(!sceneRef||!player?.active)return;
 ++outsideNavigation;
 const rejoin=liveRoom!==WORLD_LIVE_REQUEST||!!(liveMeetVisit||worldMeetInvite||guestShelter||plotReturn);
 const alreadyInside=homeInside&&!rejoin;
 closeDinoDestinations(false);clearMeetNavigation();closeSocialHub();toast('');
 if(alreadyInside)return;
 if(guestShelter)sendShelterMessage('shelter_leave');
 shelterJoinUntil=0;shelterPeers.clear();guestShelter=null;invitedShelter=false;resumeGuestShelter=false;
 worldMeetInvite=null;liveMeetVisit=null;
 if(plotReturn){clearPrivatePlotScene(sceneRef);plotReturn=null;}
 directOutdoorPosition(HOME_DOOR_X,{rejoin});
 refreshSceneShelter(sceneRef);renderPlotVisitTools();
}
function loadMapLands(scene,state){
 if(!capuOnlineAccount()||state.pending||Date.now()<(state.next??0))return;
 state.next=Date.now()+5500;
 const invite=streetInviteQuery().replace('?','&');
 state.pending=socialApi('/api/world/neighborhood?layout=directory'+invite).then(data=>{
  if(scene!==sceneRef||invite!==streetInviteQuery().replace('?','&'))return;
  if(data?.ready===true){
   const slot=data.houses?.find(p=>p.self===true)?.slot;if(Number.isSafeInteger(slot))state.homeSlot=slot;
   state.data=data;state.at=Date.now();
  }
 }).catch(()=>{}).finally(()=>{state.pending=null;});
}
function renderDinoConnectedLands(){
 const box=$('#dinoMapLands');if(!box||!sceneRef)return;
 const paths=['left','right'].map(side=>roadProfiles(sceneRef,side));
 const visiting=!!(plotReturn||liveMeetVisit||guestShelter||worldMeetInvite&&!liveRosterReady());
 if(!visiting&&liveRoom===WORLD_LIVE_REQUEST&&liveRosterReady())for(const path of paths)loadStreetNeighbors(sceneRef,path);
 const state=sceneRef.landMap??={};loadMapLands(sceneRef,state);
 const directory=state.data?.ready===true&&Date.now()-(state.at??0)<=15000?state.data:null;
 const labels=paths.flatMap(path=>(directory?normalizeStreetHouses(directory,{side:path.side,homeSlot:state.homeSlot??path.homeSlot??-1}):sharedRoadLands(path)).map(p=>({...p,side:path.side})));
 const drawable=visiting?[]:paths.flatMap(path=>sharedRoadLands(path));
 const atHome=!visiting&&(homeInside||nearHomeDoor(player?.x));
 const atTheirRefuge=new Set(liveRoom===WORLD_LIVE_REQUEST&&liveRosterReady()?Object.values(livePeers)
  .filter(p=>p.inShelter===true&&p.atOwnShelter===true).map(p=>p.friendId):[]);
 const sig=JSON.stringify([visiting,atHome,!!directory,labels.map(({key,name,x,petColor})=>[key,name,x,petColor,atTheirRefuge.has(key)]),drawable.map(p=>[p.key,p.x])]);
 if(box.dataset.sig===sig)return;box.dataset.sig=sig;
 box.replaceChildren();
 const heading=document.createElement('h3');heading.textContent='Tierras conectadas';box.append(heading);
 const own=makeSocialButton('🏡 Mi tierra · Refugio',goToOwnLand);own.dataset.ownLand='true';if(atHome)own.setAttribute('aria-current','location');box.append(own);
 const pin=(shade)=>{const dot=document.createElement('span');dot.className='map-land-color';dot.style.backgroundColor=shade||'#829f84';dot.setAttribute('aria-hidden','true');return dot;};
 const trail=$('#dinoDestinationTrail');trail?.querySelectorAll('[data-land-pin]').forEach(p=>p.remove());
 const placePin=(x,shade,title)=>{if(!trail)return;const d=pin(shade);d.dataset.landPin='true';d.title=title;d.style.left=mapPassagePercent(x,MAP_EXTENT_WIDTH)+'%';trail.append(d);};
 placePin(HOME_DOOR_X,null,'Mi tierra · Refugio');
 if(!labels.length||visiting){
  const note=document.createElement('small');
  note.textContent=!labels.length?(directory?'No hay otras tierras abiertas ahora.':capuOnlineAccount()?'Actualizando las tierras del mundo…':'Conecta tu cuenta para ver las tierras online.'):'Toca otra Tierra para ir directamente a su refugio exterior.';
  box.append(note);
 }
 for(const land of labels){
  const side=land.side;
  const row=makeSocialButton('🏡 Tierra de '+land.name+' · '+(side==='left'?'Oeste':'Este'),()=>goToPublicExterior(land,t=>toast(t),'map'));
  const atRefuge=atTheirRefuge.has(land.key),label=atRefuge?' · En su refugio':'';
  if(atRefuge)row.append(document.createTextNode(label));
  row.prepend(pin(land.petColor));placePin(land.x,land.petColor,land.name+label);
  box.append(row);
 }
}
function renderDinoDestinations(zone){
 renderDinoMapGuide();
 renderDinoConnectedLands();
 const list=$('#dinoDestinationList'),where=$('#dinoDestinationNow'),trail=$('#dinoDestinationTrail');
 if(list&&list.hidden!==!!plotReturn)list.hidden=!!plotReturn;
 renderDinoMapTrip(trail);
 if(!list)return;
 const visits=readDinoPlaceVisits(careMemory.albumPlaces,careCalendarDay()),count=Object.keys(visits).length;
 if(list.dataset.zone===zone&&list.dataset.visits===String(count)){renderDinoMapPresence(list);return;}
 list.dataset.zone=zone;list.dataset.visits=count;if(where)where.textContent='Ahora: '+zone+' · '+count+' de '+DINO_DESTINATIONS.length+' visitados';
 if(!list.children.length){
  const sections=new Map();
  for(const [id,title] of [['valley','Valle'],['left','Camino del oeste'],['right','Camino del este']]){
   const section=document.createElement('section'),heading=document.createElement('h3');
   section.className='map-destination-area';heading.textContent=title;section.append(heading);list.append(section);sections.set(id,section);
  }
  for(const place of [...DINO_DESTINATIONS].sort((a,b)=>a.x-b.x)){
  if(trail){const dot=document.createElement('span');dot.style.left=mapPassagePercent(place.x,MAP_EXTENT_WIDTH)+'%';dot.dataset.visitDot=place.key;trail.append(dot);}
  const button=document.createElement('button');
  button.type='button';button.dataset.destination=place.key;button.dataset.zoneLabel=place.side?(mapZoneForRoad(place.x)?.label||place.title):activeMapZone(place.x);
  const title=document.createElement('span'),badge=document.createElement('span');
  title.className='map-zone-title';title.textContent=button.dataset.zoneLabel;
  badge.className='map-online-badge';badge.hidden=true;badge.setAttribute('aria-hidden','true');
  button.append(title,badge);sections.get(place.side||'valley').append(button);
  }
 }
 for(const button of list.querySelectorAll('button[data-destination]')){
  const seen=!!visits[button.dataset.destination];button.dataset.visited=String(seen);
  mapDestinationLabel(button);
  if(button.dataset.zoneLabel===zone)button.setAttribute('aria-current','location');
  else button.removeAttribute('aria-current');
 }
 for(const dot of trail?.querySelectorAll('[data-visit-dot]')??[])dot.dataset.visited=String(!!visits[dot.dataset.visitDot]);
 renderDinoMapPresence(list);
}
function openDinoDestinations(){
 if(!sceneRef||!player?.active)return;
 const panel=$('#dinoDestinations');if(!panel)return;
 if(!panel.hidden){closeDinoDestinations();return;}
 closeNeedsPanel();closeFestivalPanel();closeDinoPlanPanel();
 if(mobileActionsOpen())toggleMobileActions(false);
 touchDirection=0;resetEdgeSteering();
 const guide=$('#dinoMapGuide');if(guide)delete guide.dataset.sorted;
 renderDinoDestinations($('#zone')?.textContent||activeMapZone(player.x,homeInside,shelterAppearance.type));
 panel.hidden=false;panel.querySelector('.dino-detail-card')?.scrollTo(0,0);$('#zone')?.setAttribute('aria-expanded','true');$('#closeDinoDestinations')?.focus();
 syncTelegramBackButton();
}
function goToDinoDestination(key){
 if(key==='shared-plaza'&&capuOnlineAccount()){void openOnlineShortcut('world');return;}
 const place=dinoDestination(key);
 if(place){const frontage=place.side?(sceneRef?.streetSides?.[place.side]?.lotFrontage??0):0;
  travelToDinoSpot(frontage?{...place,x:place.x+roadSign(place.side)*frontage}:place,place.title);}
}
function travelToDinoSpot(place,title){
 if(!sceneRef||!player?.active||plotReturn)return;
 closeDinoDestinations();
 if(neighborhood)stopStreetBall(neighborhood);
 cancelNeighborGame();stopDinoBowl();stopDinoWash();stopDinoMealVisual();
 clearDinoOffer();stopDinoReunion();
 if(homeInside)leaveHome();
 if(isSleeping)wakeUp();
 touchDirection=0;resetEdgeSteering();autoWalkDirection=0;specialAnim='';
 sceneRef.careBeatUntil=0;sceneRef.petTouch=null;
 setMapRoute(null);
 if(Math.abs(logicalRoadX()-place.x)<(place.reach??32)){toast('📍 Ya estás en '+title+'.');return;}
 setMapRoute(place.x);sceneRef.destinationRoute={key:place.key,x:place.x,reach:place.reach,landSide:place.landSide,landKey:place.landKey,title,activityKey:place.activityKey,postcardKey:place.postcardKey};
 toast('🗺️ Rumbo a '+title+'.');
}
function routeDecision(x,target,manual=false,reach=32){
 if(target==null)return {direction:0,finish:false,cancel:false};
 if(manual)return {direction:0,finish:false,cancel:true};
 const dx=target-x;
 return {direction:Math.abs(dx)<reach?0:Math.sign(dx),finish:Math.abs(dx)<reach,cancel:false};
}
function activeMapZone(x,inside=false,type='house'){
 if(inside)return ({cabin:'🪵 Mi cabaña',cave:'🪨 Mi cueva',tent:'⛺ Mi tienda',castle:'🏰 Mi castillo',chalet:'🏠 Mi chalet',garage:'🔧 Mi garaje',palace:'💎 Mi palacio',villa:'♨️ Mi villa'})[type]||'🏡 Mi casa';
 if(x<0||x>WORLD_W){const land=connectedRoadLotAt(x);return land?(land.self?'🏡 Mi tierra':'🏡 Tierra de '+land.name):mapZoneForRoad(x).label;}
 if(onSharedPlaza(x))return '🌍 Plaza del Valle';
 if(x>=3900&&x<=4320)return '💧 Riachuelo';
 return x>LAVA_EXIT_X?'💎 Grutas Cristalinas':x>=LAVA_MOUTH_X?'🔥 Cueva de Lava':x>=LAVA_ZONE_START?'🌋 Mirador del Volcán':x>8500?'🪨 Cañón Rojo':x>4320?'🌲 Bosque Antiguo':x>530&&x<1170?'🏞️ Lago de los Juncos':x>2500?'🌄 Colinas Doradas':'🌳 Valle Verde';
}
function setMapRoute(target=null,announce=false){
 if(!sceneRef)return;
 if(target!=null){stopHillRace(sceneRef);stopDinoWash(sceneRef);}
 sceneRef.mapRoute=target;if(target==null){sceneRef.dinoPlanMotion=null;sceneRef.destinationRoute=null;}
 const button=$('#map');if(button){
  const mapActive=Number.isFinite(target)&&!sceneRef.dinoPlanMotion;
  button.textContent=mapActive?'📍 Ir directo':'🏞️ Ruta';
  button.setAttribute('aria-pressed',String(mapActive));
 }
 if(announce)toast(target==null?'🏁 Has llegado.':target===MAP_ROUTE_RIGHT?'🗺️ Rumbo a las Grutas Cristalinas.':'🗺️ De vuelta al Valle Verde.');
}
function arriveDirectlyOnRoute(){
 const scene=sceneRef,target=scene?.mapRoute;
 if(!Number.isFinite(target)||scene.dinoPlanMotion||!player?.active||homeInside||plotReturn||liveMeetVisit?.pending)return;
 const side=roadSide(target),land=scene.destinationRoute?.landKey;
 if(land&&!sharedRoadLands(scene.streetSides?.[side]).some(p=>p.key===land&&p.x===target)){
  toast('No pude confirmar esa tierra. Abre el mapa para volver a buscarla.');return;
 }
 if(side&&!land&&!DINO_ROAD_DESTINATIONS.some(place=>place.x===target||place.side===side&&place.x+roadSign(side)*(scene.streetSides?.[side]?.lotFrontage??0)===target))return;
 const title=activeDinoMapTrip(scene)?.title??activeMapZone(target),destination=scene.destinationRoute;
 const meetPeer=scene.destinationRoute?.key==='meet'?dinoMeetFocus?.uid:null;
 // Map targets on the banks are valid; arbitrary meeting points in deep water are not spawn points.
 const x=target>3920&&target<4310?outdoorSpawnX(target):target;
 exitParcelView(scene,true);if(neighborhood)leaveNeighborhood();
 stopToChangeRoom();setMapRoute(null);
 if(isSleeping)wakeUp();
 const faceLeft=x<player.x;
 player.body.reset(x,OUTDOOR_SPAWN_Y);player.setPosition(x,OUTDOOR_SPAWN_Y).setVelocity(0,0).setAcceleration(0,0).setFlipX(faceLeft);
 scene.wasGrounded=false;scene.jumpBufferedUntil=-Infinity;
 if(scene.scooter)updateScooter(scene,0);
 followDinoOutdoors(scene);updateShelterButton(x);
 savedWorldX=x;markDinoPlacement();notePetInteraction();saveProgress();
 if(liveRoom===WORLD_LIVE_REQUEST&&liveSocket?.readyState===1&&liveSelf){
  sendPlazaGame({type:'country_route_arrive',x,peer:meetPeer??undefined,facing:faceLeft});
 }
 mapActivityArrival(destination,title,true);
}
function toggleMapRoute(){
 if(!sceneRef||!player)return;
 if(plotReturn){toast('🗺️ Vuelve a tu plaza para hacer la ruta del mapa.');return;}
 if(Number.isFinite(sceneRef.mapRoute)&&!sceneRef.dinoPlanMotion){arriveDirectlyOnRoute();return;}
 if(neighborhood)stopStreetBall(neighborhood);
 cancelNeighborGame();stopDinoBowl();
 if(sceneRef.mapRoute!=null){setMapRoute(null);player.setVelocityX(0);return;}
 if(homeInside)leaveHome();
 if(isSleeping)wakeUp();
 touchDirection=0;resetEdgeSteering();autoWalkDirection=0;specialAnim='';
 setMapRoute(player.x>=MAP_ROUTE_RIGHT-140?MAP_ROUTE_LEFT:MAP_ROUTE_RIGHT,true);
}
function removeScooter(scene=sceneRef){
 if(!scene?.scooter)return;
 if(scene===sceneRef)stopScooterRoll();
 scene.scooter.deck.destroy();scene.scooter=null;
 syncDinoRideButton();
}
function toggleScooter(){
 if(!sceneRef||!player)return;
 if(neighborhood)stopStreetBall(neighborhood);
 stopHillRace(sceneRef);cancelNeighborGame();
 const sku=sceneRef.scooter?.sku??activeDinoRideSku(),vehicle=DINO_RIDES[sku];
 if(sceneRef.scooter){removeScooter();toast(vehicle.icon+' '+vehicle.label+': guardado.');return;}
 if(homeInside){toast(vehicle.icon+' Sal al valle para usar tu vehículo.');return;}
 if(isSleeping)wakeUp();
 const scene=sceneRef;stopDinoReunion(scene);scene.greetingUntil=0;scene.greetingPending=false;
 scene.scooter=buildDinoRide(scene,sku);updateScooter(scene,0);
 if(!scene.scooterShutdownBound&&scene.events?.once){
  scene.scooterShutdownBound=true;scene.events.once('shutdown',()=>{removeScooter(scene);scene.scooterShutdownBound=false;});
 }
 syncDinoRideButton();toast(vehicle.icon+' '+vehicle.label+': ya puedes conducir o tocar Ruta.');
 if(liveSocket?.readyState===1)sendLiveEmote('skate');
}
function buildDinoRide(scene,sku,rider=player,depth=DINO_FRONT_DEPTH+.1){
 const deck=scene.add.container(rider.x,rider.y+46).setDepth(depth).setName('dino-ride-'+sku);
 if(sku!=='scooter')return buildDinoCycle(scene,deck,sku,rider);
 const base=scene.add.roundedRect?.(0,0,74,7,3,0x446e65)??scene.add.rectangle(0,0,74,7,0x446e65);
 base.setStrokeStyle(2,0x233d3a);
 const grip=scene.add.rectangle(-7,-3,52,2,0xd7e6bf);
 const accent=scene.add.rectangle(-6,2,35,1.6,0xcdbb7c,.9);
 const stem=scene.add.line(0,0,26,0,24,-33,0x264f4a).setLineWidth(4);
 const bars=scene.add.line(0,0,16,-32,33,-32,0xc0ad7b).setLineWidth(4);
 const wheels=[];
 for(const x of [-26,30]){
  const wheel=scene.add.container(x,5);
  wheel.add([scene.add.circle(0,0,7,0x243b3b).setStrokeStyle(1.45,0xa5ad9e),
   scene.add.rectangle(0,0,1.15,10,0xa6c0b4),scene.add.rectangle(0,0,1.15,10,0xa6c0b4).setAngle(60),
   scene.add.rectangle(0,0,1.15,10,0xa6c0b4).setAngle(120),scene.add.circle(0,0,2.1,0xe2ba75),
   scene.add.circle(0,-4.8,1.05,0xf5ebc7)]);
  wheels.push(wheel);
 }
 deck.add([...wheels,base,grip,accent,stem,bars]);
 return {sku,deck,wheels,spin:0,previousX:rider.x,previousSpeed:0,brakeFor:0,pose:'glide'};
}
function buildDinoCycle(scene,deck,sku,rider=player){
 const moto=sku==='motorbike',wheels=[],radius=DINO_RIDES[sku].radius,wheelY=3,wheelX=moto?39:35;
 const ink=0x293d3b,metal=0xbfceb9,deep=0x354e53,frame=moto?0x9a5344:0x398981,light=moto?0xe79264:0x76c4a4,cream=0xffe6aa;
 for(const x of [-wheelX,wheelX]){
  const wheel=scene.add.container(x,wheelY);
  const items=[scene.add.circle(0,0,radius,ink).setStrokeStyle(1.7,0x353c34),
   scene.add.circle(0,0,radius-3,moto?0x547072:0xc2c3a6),
   scene.add.circle(0,0,radius-4.9,0x314d4f)];
  for(let n=0;n<3;n++)items.push(scene.add.rectangle(0,0,moto?2.3:1.35,2*radius-9,moto?0xbb9a6f:metal).setAngle(n*60));
  items.push(scene.add.circle(0,0,3.8,0x614d42),scene.add.circle(-.8,-1,1.8,cream));
  wheel.add(items);wheels.push(wheel);
 }
 const art=scene.add.graphics();
 const line=(points,w,col,alpha=1)=>{art.lineStyle(w,col,alpha);art.beginPath();points.forEach(([x,y],i)=>i?art.lineTo(x,y):art.moveTo(x,y));art.strokePath();};
 const poly=(points,col)=>{art.fillStyle(col);art.beginPath();points.forEach(([x,y],i)=>i?art.lineTo(x,y):art.moveTo(x,y));art.closePath();art.fillPath();};
 const block=(x,y,w,h,r,col)=>{art.fillStyle(col);art.fillRoundedRect(x,y,w,h,r);};
 const dot=(x,y,r,col)=>{art.fillStyle(col);art.fillCircle(x,y,r);};
 if(moto){
  line([[-48,-2],[-44,-9],[-34,-12],[-22,-10]],4,deep);line([[29,-10],[38,-14],[50,-8]],4,frame);
  line([[-38,3],[-16,-12],[13,0],[39,2]],6,ink);line([[-38,2],[-16,-12],[13,-1],[38,2]],2.2,metal);
  line([[36,3],[22,-23],[20,-34],[30,-34]],5,ink);line([[34,-3],[25,-18]],2,metal);
  poly([[-38,-15],[-25,-25],[-3,-23],[4,-17],[17,-27],[34,-20],[28,-11],[13,-9],[2,-3],[-18,-9]],ink);
  poly([[-37,-16],[-26,-22],[-10,-21],[-9,-15],[-23,-10]],frame);
  block(-26,-27,34,8,4,0x303130);
  block(-18,-28,20,2,1,0x918477);
  poly([[2,-17],[7,-24],[22,-27],[31,-23],[29,-15],[17,-11],[1,-9]],frame);
  line([[9,-20],[19,-23],[26,-20]],2.1,light);
  block(-7,-12,21,15,4,deep);for(let n=0;n<3;n++)line([[-3,-8+n*3],[11,-8+n*3]],1,metal);
  line([[-28,8],[-11,8],[-2,5],[8,5]],4,0x81988d);
  block(26,-29,11,7,3,ink);block(33,-28,6,5,2,cream);
  block(-39,-18,8,4,2,0xf08861);
 }else{
  const rear=[-35,3],front=[35,3],crank=[-2,-1],seat=[-14,-23],head=[18,-24];
  line([rear,seat,head,crank,rear],5.4,ink);line([seat,crank],5.4,ink);
  line([rear,seat,head,crank,rear],2.65,frame);line([seat,crank],2.65,light);
  line([[17,-25],front],5,ink);line([[19,-23],[33,0]],2,metal);
  line([[18,-23],[16,-33],[27,-34]],4,ink);block(23,-36,10,4,2,cream);
  line([[-14,-24],[-17,-31]],3,ink);block(-25,-33,22,6,3,ink);block(-22,-33,13,2,1,0xb7a58d);
  line([[-5,-2],[6,-7],[12,-7]],2,metal);dot(-2,-1,3.7,0xb79a72);
  block(20,-25,7,4,1,cream);dot(-36,-8,2.1,0xef926d);
 }
 deck.add([...wheels,art]);
 return {sku,deck,wheels,spin:0,previousX:rider.x,previousSpeed:0,brakeFor:0,pose:'glide'};
}
function scooterArtMotion({vx,ax,x,previousX,previousSpeed,brakeFor=0,spin=0,dt,scale,grounded,reduce=false,radius=7,allowPush=true}){
 const elapsed=Math.max(0,Math.min(70,dt||0)),speed=Math.abs(vx);
 const distance=Math.abs(x-previousX),rolling=Number.isFinite(distance)&&distance<95&&(speed>3||previousSpeed>3||distance>.15);
 const angle=rolling&&!reduce?((spin+distance/(radius*scale)*180/Math.PI+540)%360)-180:spin;
 const loss=previousSpeed-speed,opposes=speed>30&&vx*ax<0;
 const brake=grounded&&!reduce?(opposes||previousSpeed>95&&loss>7?180:Math.max(0,brakeFor-elapsed)):0;
 const pushing=allowPush&&grounded&&!reduce&&speed>18&&vx*ax>0&&speed<290;
 return {spin:angle,brakeFor:brake,pose:brake>0&&speed>23?'brake':pushing?'push':'glide',previousX:x,previousSpeed:speed};
}
function updateScooter(scene,delta){
 const ride=scene.scooter;if(!ride)return;
 const body=player.body,velocity=body.velocity;
 const scale=Math.min(1.02,player.scaleX),face=player.flipX?-1:1,reduce=reduceWindMotion(scene);
 const radius=DINO_RIDES[ride.sku].radius,allowPush=ride.sku==='scooter';
 const motion=scooterArtMotion({...ride,vx:velocity.x,ax:body.acceleration.x,x:player.x,dt:delta,scale,grounded:body.blocked.down,reduce,radius,allowPush});
 Object.assign(ride,motion);
 ride.deck.setPosition(player.x,body.bottom+dinoForegroundY()-(radius+(allowPush?5:3))*scale).setScale(face*scale,scale);
 ride.deck.setRotation(reduce||body.blocked.down?0:face*Math.max(-.15,Math.min(.15,velocity.y*.00024)));
 ride.wheels.forEach(w=>{if(w.angle!==ride.spin)w.setAngle(ride.spin);});
}
function riverRescueX(x,lastSafe,direction=0){
 if(Number.isFinite(lastSafe)&&lastSafe>3760&&lastSafe<4480&&(lastSafe<=3910||lastSafe>=4320))return lastSafe;
 return direction<0?4350:direction>0?3880:x<4115?3880:4350;
}
function socialTrick(kind){
 if(!player||!sceneRef)return;
 stopRainTogether(sceneRef);
 if(kind==='skate'){toggleScooter();return;}
 if(kind==='ball'&&!homeInside&&!plotReturn){const n=closestGameNeighbor(npcs,player.x,245);if(n){startNeighborGame('ball',n);return;}}
 cancelNeighborGame();
 if(isSleeping)wakeUp();
 if(actionLock)return;actionLock=true;setTimeout(()=>actionLock=false,700);
 const x=player.x,y=player.y-55+dinoForegroundY(),flip=player.flipX?-1:1;
 if(kind==='ball'){
  const ball=createVisibleBall(x+flip*35,y).setDisplaySize(32,32);playDinoSound('ballTap');
  sceneRef.tweens.add({targets:ball,x:x+flip*(homeInside?110:175),y:y-12,duration:620,ease:'Sine.easeOut',yoyo:true,onYoyo:()=>{ball.setTint(0xffd45c);playDinoSound('ballTap','trail',.76);},onComplete:()=>{ball.destroy();playDinoSound('ballTap','trail',.68);}});
  specialAnim='dino-play';specialAnimUntil=Date.now()+950;player.anims.play('dino-play',true);
  meters.happiness=Math.min(100,meters.happiness+9);meters.energy=Math.max(0,meters.energy-2);
  rememberPetCare('ball');toast('⚽ '+petName+' juega con la pelota.');
 }else if(kind==='joke'){
  showPetThought('😜');player.setFlipX(!player.flipX);player.setAngle(13);
  sceneRef.tweens.add({targets:player,angle:-13,duration:110,yoyo:true,repeat:4,onComplete:()=>player?.setAngle(0)});
  meters.happiness=Math.min(100,meters.happiness+7);
  toast('😜 '+petName+' cuenta una broma. ¡Qué gracioso!');
  broadcastTrick('joke','¡Tengo una broma para vosotros!');
 }else if(kind==='prank'){
  showPetThought('🤪');const confetti=['✨','💫','🎉','😂','🍃'];
  for(let i=0;i<5;i++){const t=sceneRef.add.text(x+(Math.random()-.5)*100,y-20-Math.random()*30,confetti[i],{fontSize:'22px'}).setOrigin(.5).setDepth(16);sceneRef.tweens.add({targets:t,y:t.y-65-Math.random()*35,x:t.x+(Math.random()-.5)*70,alpha:0,duration:850,onComplete:()=>t.destroy()});}
  sceneRef.tweens.add({targets:player,scaleX:1.2,duration:140,yoyo:true,repeat:3,onComplete:()=>player?.setScale(1.05*ageInfo().scale)});
  meters.happiness=Math.min(100,meters.happiness+8);
  toast('🤪 ¡'+petName+' ha hecho una travesura!');
  broadcastTrick('prank','¡Os he gastado una pequeña broma!');
 }
 updateHud();saveProgress();
}

$('#eat').addEventListener('click',()=>performAction('eat'));
$('#drink').addEventListener('click',()=>performAction('drink'));
$('#wash').addEventListener('click',()=>performAction('wash'));
$('#warmPet').addEventListener('click',()=>performAction('warm'));
$('#coolPet').addEventListener('click',()=>performAction('cool'));
$('#petStroke')?.addEventListener('click',()=>performAction('pet'));
$('#petMedicine')?.addEventListener('click',()=>performAction('medicine'));
const cleanHomeButton=document.createElement('button');cleanHomeButton.id='cleanHome';cleanHomeButton.type='button';cleanHomeButton.textContent='🧹 Limpiar casa';cleanHomeButton.hidden=true;cleanHomeButton.style.display='none';$('#wash').insertAdjacentElement('afterend',cleanHomeButton);cleanHomeButton.addEventListener('click',cleanHouse);
$('#play').addEventListener('click',()=>startSocialOrNeighborGame('jumps'));
$('#ball').addEventListener('click',()=>startSocialOrNeighborGame('ball'));
$('#npcPlay')?.addEventListener('click',()=>{if(homeInside){closeSocialHub();performAction('play');return;}if(startNeighborGame('play'))closeSocialHub();});
$('#npcMuck')?.addEventListener('click',()=>startSocialOrNeighborGame('muck'));
$('#npcTease')?.addEventListener('click',()=>startSocialOrNeighborGame('tease'));
$('#skate').addEventListener('click',()=>socialTrick('skate'));
$('#joke').addEventListener('click',()=>{closeSocialHub();socialTrick('joke');});
$('#prank').addEventListener('click',()=>{closeSocialHub();socialTrick('prank');});
$('#soloTtt')?.addEventListener('click',()=>startSoloTtt());
$('#openRexRally')?.addEventListener('click',rexRallyUi.open);
$('#socialBall')?.addEventListener('click',()=>startSocialOrNeighborGame('ball'));
$('#socialPlay')?.addEventListener('click',()=>startSocialOrNeighborGame('jumps'));
$('#socialPrank')?.addEventListener('click',()=>startSocialOrNeighborGame('prank'));
$('#socialKiss')?.addEventListener('click',()=>startSocialOrNeighborGame('kiss'));
$('#acceptChallenge').addEventListener('click',()=>{if(!pendingChallenge||liveSocket?.readyState!==1){$('#acceptChallenge').hidden=true;return;}const challengeId=pendingChallenge.id;sendLiveEmote('accept',{challengeId});startCoopPlay('tu rival');});

$('#rest').addEventListener('click',()=>performAction('sleep'));$('#quickWake')?.addEventListener('click',()=>performAction('sleep'));
$('#visit').addEventListener('click',()=>startSocialOrNeighborGame('wave'));

let plazaOpen=false,backButtonBound=false;
const shelterApi=()=>apiHeaders();
function setShelterStatus(value){const node=$('#shelterNotice');if(node)node.textContent=value;}
async function loadShelterShop(){
 if(shelterShopLoading)return shelterShopLoading;
 if(!capuOnlineAccount()){shelterShop={enabled:false,items:[]};return shelterShop;}
 shelterShopLoading=(async()=>{
  try{
   const r=await fetch('/api/shelter-shop',{headers:shelterApi(),cache:'no-store',signal:globalThis.AbortSignal?.timeout?.(8500)});
   if(!r.ok)throw Error('No disponible');
   const d=await r.json();if(!d.ok||!Array.isArray(d.items))throw Error('No disponible');
   shelterShop=d;refreshSceneShelter();syncDinoRideButton();
  }catch(_){shelterShop={enabled:false,items:shelterShop?.items||[]};}
  finally{shelterShopLoading=null;if(shelterDraft&&shelterMode==='shop')renderShelterEditor();}
  return shelterShop;
 })();
 return shelterShopLoading;
}
let dinoShopPreview=null,showDinoOrders=false,dinoOrdersRequest=0;
function renderDinoOrderList(rows){
 const list=$('#shelterOrderList');list.replaceChildren();
 const status=$('#shelterOrdersStatus');
 const labels={fulfilled:'Entregado',checking:'Pendiente de confirmación',refunded:'Reembolsado',review:'Cargo en revisión',unconfirmed:'Sin confirmación'};
 for(const o of rows.slice(0,12)){
  if(!Object.hasOwn(labels,o.status)||typeof o.title!=='string'||!Number.isSafeInteger(o.stars)||!Number.isFinite(o.at))continue;
  const row=document.createElement('li'),title=document.createElement('strong'),meta=document.createElement('small'),badge=document.createElement('span');
  title.textContent=o.title;
  meta.textContent=new Date(o.at).toLocaleString('es-ES',{dateStyle:'short',timeStyle:'short'})+' · '+o.stars+' Telegram Stars';
  badge.textContent=labels[o.status];badge.dataset.orderStatus=o.status;
  row.append(title,meta,badge);list.append(row);
 }
 const wait=rows.some(o=>['checking','unconfirmed','review'].includes(o.status));
 status.textContent=!list.children.length?'Todavía no tienes compras recientes.':wait?'Si ves un cargo pendiente o en revisión, no vuelvas a pagar. Usa /paysupport en el bot.':'Se muestran hasta 12 compras recientes.';
}
async function loadDinoOrderHistory(){
 const list=$('#shelterOrderList'),status=$('#shelterOrdersStatus'),refresh=$('#shelterOrdersRefresh');
 const current=++dinoOrdersRequest;
 if(!capuOnlineAccount()){list.replaceChildren();status.textContent='Conecta tu cuenta de CapuRex para ver tus compras.';refresh.disabled=true;return;}
 refresh.disabled=true;status.textContent='Consultando tus compras…';
 try{
  const result=await socialApi('/api/shelter-shop/history');
  if(current!==dinoOrdersRequest||!showDinoOrders||!shelterDraft)return;
  if(!Array.isArray(result.orders))throw Error('Compras no disponibles');
  renderDinoOrderList(result.orders);void loadWallet();
 }catch(_){
  if(current===dinoOrdersRequest&&showDinoOrders)status.textContent='No pude consultar tus compras. Pulsa Actualizar para volver a intentar.';
 }finally{if(current===dinoOrdersRequest)refresh.disabled=false;}
}
function toggleDinoOrderHistory(){
 if(!shelterDraft||shelterMode!=='shop')return;
 showDinoOrders=!showDinoOrders;
 dinoOrdersRequest++;
 renderShelterEditor();
 if(showDinoOrders){$('#shelterOrderList').replaceChildren();void loadDinoOrderHistory();$('#shelterOrdersHeading').focus();}
 else $('#shelterShowOrders').focus();
}

function paintCatalogDino(c,sku){
 const src=document.createElement('canvas');src.width=160;src.height=144;
 const ctx=src.getContext('2d',{willReadFrequently:true});
 const scene=sceneRef,base=scene?.textures?.get('dino');
 if(base?.getSourceImage)ctx.drawImage(base.getSourceImage(),0,0,160,144,0,0,160,144);
 else makeDinoTexture(null,ctx);
 const image=ctx.getImageData(0,0,160,144),age=rexAgeIds[ageInfo().stage]??0,painted=!!scene?.rexVisualKey;
 const crown=wardrobeCrown(image.data,{fallback:!painted});
 if(crown){
  const has=id=>sku===id||dinoWardrobeEquipped(id);
  if(has('winter_coat')){
   const layer=document.createElement('canvas');layer.width=160;layer.height=144;
   const overlay=layer.getContext('2d');
   paintWardrobeCoat(overlay,crown.x-(painted?23:22),Math.min(102,crown.y+(painted?66:76)),{age});
   overlay.globalCompositeOperation='destination-in';overlay.drawImage(src,0,0);
   ctx.drawImage(layer,0,0);
  }
  if(has('wool_hat'))paintWardrobeHat(ctx,crown.x,crown.y,{age});
 }
 c.drawImage(src,76,0,168,151);
}
function paintCatalogRide(c,id,{oval,line,curve,poly,fade}){
 const scooter=id==='scooter',moto=id==='motorbike',ink='#294140',cream='#f2d9a2';
 const hue=moto?'#b95d4d':'#3e9187',light=moto?'#eaa17f':'#9cd4b1';
 const points=scooter?[[96,124],[221,124]]:moto?[[83,117],[234,117]]:[[89,117],[230,117]];
 const radius=scooter?12:moto?21:23;
 for(const [x,y] of points){
  oval(x,y,radius,radius,ink);oval(x,y,radius-4,radius-4,'#a2b3a5');oval(x,y,radius-6,radius-6,'#526e6a');
  for(let i=0;i<6;i++)line([[x,y],[x+(radius-6)*Math.cos(i*Math.PI/3),y+(radius-6)*Math.sin(i*Math.PI/3)]],'#d3d9b8',1.25);
  oval(x,y,3.8,3.8,cream);
 }
 if(scooter){
  curve(80,107,148,11,5,ink);curve(84,108,140,6,3,'#588c80');
  line([[218,103],[208,47],[226,47]],'#3b6660',7);
  line([[194,47],[224,47]],cream,5);curve(115,106,65,2.4,1,'#c7daac');
 }else if(moto){
  line([[83,117],[130,97],[186,103],[234,117]],ink,8);
  line([[234,117],[222,64],[212,48],[226,45]],'#5a726d',6);
  curve(104,77,93,33,12,fade('#ea9878','#9d4f47',121));
  poly([[155,77],[188,65],[211,76],[203,94],[168,98]],light);
  curve(106,74,57,9,5,ink);curve(125,99,69,22,6,'#4d6265');curve(130,113,80,5,2,'#acb8a7');
  oval(220,72,8,7,'#fff0bb');curve(80,79,16,6,3,'#b04b44');
 }else{
  line([[89,117],[136,116],[126,76],[206,77],[136,116],[192,98],[230,117]],hue,6.5);
  line([[230,117],[211,59],[225,56]],ink,5);
  line([[124,76],[120,56]],ink,5);curve(106,51,36,9,4,ink);line([[130,115],[148,122]],ink,3);curve(140,120,18,4,2,cream);
  oval(136,116,8,8,light);curve(207,53,24,5,2,'#59756d');
 }
}
function createCatalogPreview(key,id,name){
 const figure=document.createElement('figure');figure.className='dino-catalog-preview';
 const c=document.createElement('canvas');c.width=320;c.height=154;c.setAttribute('role','img');
 const pet=petName||'Dino';
 c.setAttribute('aria-label',key==='wear'?pet+' con '+name:name);
 const ctx=c.getContext('2d');
 if(ctx){
  const tools=shelterCanvasTools(ctx),{oval,fade,line}=tools;
  ctx.fillStyle=fade('#dcecdf','#fbf3d9',154);ctx.fillRect(0,0,320,154);
  oval(52,119,150,28,'#b8d2a580');oval(232,123,136,29,'#bfd4aa9c');oval(160,134,96,10,'#4a6c5540');
  if(key==='wear')paintCatalogDino(ctx,id);
  else paintCatalogRide(ctx,id,tools);
  for(const [x,y] of [[37,42],[270,34],[288,63]]){
   line([[x-4,y],[x+4,y]],'#fcf7d8',1.6);line([[x,y-4],[x,y+4]],'#fcf7d8',1.6);
  }
 }
 const caption=document.createElement('figcaption');
 caption.textContent=key==='wear'?'Así le queda a '+pet+'. No se equipa ni se cobra.':'Vista previa. No cambia tu vehículo ni se cobra.';
 figure.append(c,caption);return figure;
}

function renderShelterEditor(){
 if(!shelterDraft)return;
 const root=$('#shelterHub');if(!root)return;
 const look=effectiveShelter(true),canvas=$('#shelterPreview'),ctx=canvas?.getContext?.('2d');
 if(ctx){paintShelterOutside(ctx,look,true);canvas.setAttribute('aria-label','Vista previa: '+SHELTER_TYPES[look.type]+', '+SHELTER_PALETTES[look.palette]);}
 for(const btn of root.querySelectorAll('[data-shelter-key]')){
  const active=look[btn.dataset.shelterKey]===btn.dataset.shelterValue;
  btn.classList.toggle('selected',active);btn.setAttribute('aria-pressed',String(active));
 }
 for(const btn of root.querySelectorAll('[data-free-decor]')){
  const id=btn.dataset.shelterValue,unlock=ownsShelterDecor(id);btn.disabled=!unlock;
  btn.querySelector('small').textContent=unlock?(id==='none'?'Exterior sencillo':'Disponible'):SHELTER_DECOR[id].hint;
 }
 const flag=$('#shelterSpainFlag'),name=$('#shelterSignText'),notice=$('#shelterSignInfo');
 if(flag)flag.checked=look.flag==='ES';
 if(name){
  name.disabled=!ownsShelterProduct('house_sign');
  if(document.activeElement!==name)name.value=look.sign||'';
  name.setAttribute('aria-invalid',String(!!look.sign&&!dinoHouseSign(look.sign)));
 }
 if(notice)notice.textContent=ownsShelterProduct('house_sign')?'Hasta 26 caracteres. Déjalo vacío si no quieres mostrarlo.':'Desbloquéalo en Tienda Stars para escribir tu propio cartel.';
 const shop=shelterMode==='shop';
 root.dataset.mode=shelterMode;
 $('#shelterTitle').textContent=shop?'🛍️ Tienda':'Diseño del exterior';
 $('#closeShelter').setAttribute('aria-label',shop?'Cerrar tienda':'Cerrar diseño del exterior');
 $('#shelterEdit').hidden=shop;$('#shelterStore').hidden=!shop;
 const housePreview=shop&&!showDinoOrders&&Boolean(shelterDraftShopPreview);
 root.querySelector('.shelter-stage')?.classList.toggle('shop-house-preview',housePreview);
 if(ctx&&housePreview&&shelterDraftShopPreview==='sign')paintShelterOutside(ctx,{...look,sign:'La casa de Dino'},true);
 const apply=$('#applyShelter');apply.hidden=shop&&(!housePreview||shelterDraftShopPreview!=='house');
 apply.textContent=shop?'Guardar en mi refugio':'Guardar diseño';
 apply.disabled=!canApplyShelter(look);
 if(!shop)return;
 $('#shelterOrders').hidden=!showDinoOrders;
 $('#shelterShowOrders').setAttribute('aria-expanded',String(showDinoOrders));
 $('#shelterShowOrders').textContent=showDinoOrders?'Volver a la tienda':'🧾 Mis compras';
 $('#shelterShopCatalog').hidden=showDinoOrders;
 if(showDinoOrders)return;
 const list=$('#shelterShopItems'),previous=document.activeElement?.dataset.shopFocus;list.replaceChildren();
 const admin=shelterShop?.admin_free===true,enabled=admin||shelterShop?.enabled===true&&typeof window.Telegram?.WebApp?.openInvoice==='function';
 const tabs=$('#shelterShopFilters');for(const b of tabs.querySelectorAll('button'))b.setAttribute('aria-pressed',String(b.dataset.shopFilter===dinoShopFilter));
 const balance=$('#shelterShopBalance');
 const wallet=walletFresh?walletBalance:!walletRevision?shelterShop?.wallet:null;
 if(balance)balance.textContent=wallet?'Mochila: 💎 '+(wallet.diamonds??0)+' · ⭐ '+(wallet.stars??0):'';
 const groups=[
  {id:'supplies',label:'🎒 Paquetes para la mochila',key:'supplies',entries:Object.entries(DINO_SHOP_PACKS)},
  {id:'wear',label:'🧣 Ropa de Dino',key:'wear',entries:Object.entries(DINO_WARDROBE)},
  {id:'ride',label:'🚲 Vehículos',key:'ride',entries:Object.entries(DINO_SHOP_VEHICLES)},
  {id:'refuge',label:'🏰 Refugios de lujo',key:'type',entries:Object.entries(LUXURY_SHELTERS)},
  {id:'design',label:'🎨 Diseños de exterior',key:'decor',entries:Object.entries(SHELTER_DECOR).filter(([,v])=>v.paid)},
  {id:'design',label:'🪧 Cartel de la fachada',key:'sign',entries:Object.entries(DINO_HOUSE_SIGN)},
  {id:'nursery',label:'🪺 Bebé y nido',key:'nursery',entries:Object.entries(DINO_NURSERY_COSMETICS)}
 ];
 for(const {id:section,label,key,entries} of groups){
  if(dinoShopFilter!=='all'&&dinoShopFilter!==section)continue;
  const group=document.createElement('section'),heading=document.createElement('h3');
  group.className='shelter-shop-group';heading.textContent=label;group.append(heading);list.append(group);
  for(const [id,product] of entries){
   const item=shelterShop?.items?.find(i=>i.id===id),owned=item?.owned===true||id==='scooter';
   const repeat=key==='supplies',equipped=key==='wear'?dinoWardrobeEquipped(id):key==='nursery'?nurseryCosmeticsActive().includes(id):key==='ride'&&dinoVehicle===id;
   const row=document.createElement('div'),detail=document.createElement('div'),title=document.createElement('strong'),meta=document.createElement('small');
   row.className='shelter-shop-item';row.dataset.shelterSku=id;title.textContent=product.name;
   if(product.detail){const description=document.createElement('small');description.textContent=product.detail;detail.append(title,description);}
   else detail.append(title);
   meta.className='shelter-product-state';
   meta.textContent=item?.refund_review?'Cargo en revisión · /paysupport':equipped?'Equipado':owned?(id==='scooter'?'Siempre disponible':item?.gifted?'🎁 Regalo recibido':'En tu colección'):item?(admin?'Gratis · administrador':item.stars+' Telegram Stars'+(repeat?' · paquete':' · pago único')):repeat?'Se compra desde Telegram':'Disponible en la tienda de Telegram';
   detail.append(meta);row.append(detail);
   if(key==='nursery'){
    const view=makeSocialButton(dinoShopPreview===id?'Ocultar':'Ver en el nido',()=>{dinoShopPreview=dinoShopPreview===id?null:id;renderShelterEditor();});
    view.dataset.shopFocus='swatch-'+id;view.setAttribute('aria-label','Vista previa de '+product.name);row.append(view);
    if(owned){
     const toggle=makeSocialButton(equipped?'Quitar del nido':'Poner en el nido',()=>{
      if(equipNurseryCosmetic(id)){renderShelterEditor();setShelterStatus(equipped?'Accesorio retirado.':nurseryBabies.length?'Accesorio puesto en tu nido.':'Guardado. Se verá cuando tengas un huevo o una cría.');}
     });
     toggle.dataset.shopFocus='equip-'+id;row.append(toggle);
    }
   }
   if(key==='sign'){
    const signButton=document.createElement('button');signButton.type='button';signButton.textContent=owned?'Editar cartel':'Ver cartel';
    signButton.dataset.shopFocus='sign-'+id;
    signButton.addEventListener('click',()=>{
     if(owned){setShelterTab('edit');$('#shelterSignText')?.focus();return;}
     if(ctx){shelterDraftShopPreview='sign';renderShelterEditor();setShelterStatus('Vista previa. Desbloquea el cartel para escribir tu propio nombre.');canvas?.scrollIntoView?.({block:'nearest'});}
    });row.append(signButton);
   }
   if(key==='type'||key==='decor'){
   const preview=document.createElement('button');preview.textContent=owned?'Usar':'Ver';preview.type='button';
   preview.dataset.shopFocus='preview-'+id;
   preview.classList.toggle('selected',look[key]===id);preview.setAttribute('aria-pressed',String(look[key]===id));
   preview.setAttribute('aria-label',(owned?'Usar ':'Ver ')+product.name);
   preview.addEventListener('click',()=>{
    shelterDraftShopPreview='house';shelterDraft[key]=id;
    if(key==='type'&&!ownsShelterDecor(shelterDraft.decor))shelterDraft.decor='none';
    if(key==='decor'&&!ownsShelterType(shelterDraft.type))shelterDraft.type=effectiveShelter().type;
    renderShelterEditor();
    setShelterStatus(owned?'En tu colección. Pulsa Aplicar para guardarlo.':'Vista previa: no cambia tu refugio ni cobra Stars.');
    canvas?.scrollIntoView?.({block:'nearest'});
   });row.append(preview);
   }else if(key==='ride'||key==='wear'){
    const view=document.createElement('button');view.type='button';view.dataset.shopFocus='swatch-'+id;
    const expanded=dinoShopPreview===id;
    view.textContent=expanded?'Ocultar':'Ver';view.setAttribute('aria-label',(expanded?'Ocultar ':'Ver ')+product.name);
    view.setAttribute('aria-expanded',String(expanded));
    view.addEventListener('click',()=>{dinoShopPreview=dinoShopPreview===id?null:id;renderShelterEditor();});
    row.append(view);
    if(owned){
    const equip=document.createElement('button');equip.type='button';equip.dataset.shopFocus='equip-'+id;
    equip.textContent=key==='wear'?(equipped?'Quitar':'Poner'):(equipped?'Equipado':'Equipar');
    equip.setAttribute('aria-label',(key==='wear'&&equipped?'Quitar ':'Equipar ')+product.name);
    equip.disabled=key==='ride'&&equipped;
    equip.addEventListener('click',()=>{
     const ok=key==='wear'?setDinoWardrobe(id):setDinoVehicle(id);
     if(ok){renderShelterEditor();setShelterStatus(key==='wear'&&equipped?product.name+' quitado.':'Equipado: '+product.name+'.');}
     else setShelterStatus('No se pudo equipar ahora.');
    });row.append(equip);
    }
   }
   if(enabled&&!owned&&item&&!item.refund_review&&(!repeat||
     item.repeatable===true&&item.currency===product.currency&&item.quantity===product.quantity)){
    const buy=document.createElement('button');buy.type='button';buy.className='shelter-buy';buy.textContent=admin?'Recoger gratis':'⭐ '+item.stars;buy.disabled=shelterInvoicePending;
    buy.dataset.shopFocus='buy-'+id;
    buy.setAttribute('aria-label',admin?'Recoger '+product.name+' gratis':'Comprar '+product.name+' por '+item.stars+' Telegram Stars');
    buy.addEventListener('click',()=>purchaseShelterItem(item));row.append(buy);
   }
   if(enabled&&!repeat&&item&&item.giftable!==false&&shelterShop?.gift_friends?.length){
    const detailGift=document.createElement('details'),caption=document.createElement('summary');caption.textContent='🎁 Regalar';detailGift.append(caption);
    const select=document.createElement('select');select.setAttribute('aria-label','Amigo que recibe '+product.name);
    select.append(new Option('Elige un amigo',''),...shelterShop.gift_friends.map(f=>new Option(f.name,f.id)));
    const give=makeSocialButton(admin?'Enviar gratis':'Regalar por ⭐ '+item.stars,()=>{if(!select.value){setShelterStatus('Elige a quién enviar el regalo.');return;}return purchaseShelterItem(item,select.value);});
    detailGift.append(select,give);row.append(detailGift);
   }
   group.append(row);
   if(dinoShopPreview===id&&(key==='ride'||key==='wear'))group.append(createCatalogPreview(key,id,product.name));
   else if(dinoShopPreview===id&&key==='nursery')group.append(createNurseryShopPreview(id));
  }
 }
 if(previous)[...list.querySelectorAll('button[data-shop-focus]')].find(b=>b.dataset.shopFocus===previous)?.focus({preventScroll:true});
 const terms=$('#shelterTerms'),meta=shelterShop?.terms_version?{version:shelterShop.terms_version,text:shelterShop.terms}:null;
 terms.hidden=!enabled||!meta?.version||!meta?.text;
 $('#shelterTermsText').textContent=meta?.text||'';
 if(!terms.hidden&&terms.dataset.version!==meta.version){terms.dataset.version=meta.version;$('#shelterAccept').checked=false;}
 const needsTelegram=!admin&&typeof window.Telegram?.WebApp?.openInvoice!=='function';
 $('#shelterOpenInTelegram').hidden=!needsTelegram;
 $('#shelterShopHint').textContent=admin?'Acceso de administrador: todo el catálogo es gratis.':enabled?'Los precios se muestran en Telegram Stars. Las estrellas de tu mochila son del juego.':needsTelegram?'Puedes explorar la tienda aquí. Para pagar con Telegram Stars, abre el juego desde el bot.':shelterShopLoading||!shelterShop?'Cargando precios…':'No se pudieron cargar las compras. Cierra la tienda y vuelve a abrirla.';
}
function openShelterEditor(mode='edit'){
 if(guestShelter&&mode!=='shop'){toast('Puedes diseñar tu exterior al salir del refugio de otra mascota.');return;}
 const box=$('#shelterHub');if(!box)return;
 closePrivateChat();closePlazaChat();if(!$('#socialHub')?.hidden)closeSocialHub();
 if(!$('#dinoDestinations')?.hidden)closeDinoDestinations();
 shelterSession++;shelterFocus=document.activeElement;shelterDraftShopPreview=false;shelterDraft={...shelterAppearance};shelterMode=mode==='shop'?'shop':'edit';dinoShopFilter='all';dinoShopPreview=null;showDinoOrders=false;dinoOrdersRequest++;box.hidden=false;
 setMapRoute(null);touchDirection=0;resetEdgeSteering();autoWalkDirection=0;setShelterStatus('');
 renderShelterEditor();if(capuOnlineAccount())loadShelterShop().then(()=>{if(shelterDraft)renderShelterEditor();});syncTelegramBackButton();
 $('#closeShelter')?.focus?.();
}
function closeShelterEditor(){
 const box=$('#shelterHub');if(!box)return;
 box.hidden=true;shelterDraft=null;showDinoOrders=false;dinoOrdersRequest++;syncTelegramBackButton();shelterFocus?.focus?.();shelterFocus=null;
}
function applyShelterEdit(){
 if(!canApplyShelter(shelterDraft))return;
 shelterAppearance=readShelter(shelterDraft).appearance;
 refreshSceneShelter();saveProgress();closeShelterEditor();toast('🏡 Refugio guardado. Se conservan tus muebles.');
}
function setShelterTab(mode){
 if(!shelterDraft)return;
 shelterMode=mode;shelterDraftShopPreview=false;showDinoOrders=false;dinoOrdersRequest++;setShelterStatus('');renderShelterEditor();
 if(mode==='shop')loadShelterShop();
}
const dinoAdminGrantKeys=new Map();
async function purchaseShelterItem(item,giftTo=null){
 const tg=window.Telegram?.WebApp,terms=shelterShop?.terms_version?{version:shelterShop.terms_version}:null,session=shelterSession;
 const admin=shelterShop?.admin_free===true;
 if(shelterInvoicePending||!item?.id||!admin&&(!shelterShop?.enabled||!terms?.version||!tg?.openInvoice))return;
 if(!admin&&!$('#shelterAccept')?.checked){setShelterStatus('Lee y acepta las condiciones antes de comprar.');$('#shelterAccept')?.focus?.();return;}
 shelterInvoicePending=true;renderShelterEditor();
 const finish=()=>{shelterInvoicePending=false;if(shelterMode==='shop')renderShelterEditor();};
 try{
  const nonceKey=item.id+':'+(giftTo||'');
  const key=admin||giftTo?(dinoAdminGrantKeys.get(nonceKey)||crypto.randomUUID()):null;
  if(key)dinoAdminGrantKeys.set(nonceKey,key);
  const req=await fetch('/api/shelter-shop/invoice',{method:'POST',headers:shelterApi(),signal:globalThis.AbortSignal?.timeout?.(8500),body:JSON.stringify({id:item.id,terms_version:terms?.version,request_id:key,...(giftTo?{gift_to:giftTo}:{})})});
  const data=await req.json();
  if(admin&&req.ok&&data.ok&&data.granted&&data.admin_free){
   dinoAdminGrantKeys.delete(nonceKey);await Promise.all([loadShelterShop(),loadWallet()]);setShelterStatus(giftTo?'Regalo enviado gratis.':'Recogido gratis. Ya está en tu mochila.');finish();return;
  }
  if(!req.ok||!data.ok||!data.invoice_url||admin){const wait=Number(data.retry_after_seconds);throw Error((data.error||'No se pudo abrir la compra.')+(Number.isFinite(wait)&&wait>0?' Si no hubo ningún cargo, puedes reintentar en '+Math.ceil(wait/60)+' min.':''));}
  tg.openInvoice(data.invoice_url,async status=>{
   if(status!=='paid'&&status!=='pending'){setShelterStatus(status==='failed'?'La compra no se ha completado.':'Compra cancelada.');finish();return;}
   setShelterStatus('Comprobando la compra con Telegram…');
   let confirmation='pending';
   for(let i=0;i<6;i++){
    if(typeof data.order_id==='string'){
     try{
      const answer=await socialApi('/api/shelter-shop?order='+encodeURIComponent(data.order_id));
      if(answer.order?.id===data.order_id&&answer.order?.sku===item.id)confirmation=answer.order.status;
     }catch(_){}
    }else if(!item.repeatable){
     await loadShelterShop();if(ownsShelterProduct(item.id))confirmation='fulfilled';
    }
    if(confirmation==='fulfilled'||confirmation==='refunded')break;
    if(i<5)await new Promise(r=>setTimeout(r,1400));
   }
   const sameEditor=!!shelterDraft&&shelterSession===session;
   if(confirmation==='fulfilled'){
    await Promise.all([loadShelterShop(),loadWallet()]);
    if(giftTo){dinoAdminGrantKeys.delete(nonceKey);setShelterStatus('Regalo enviado. Ya está en la colección de tu amigo.');finish();return;}
    if(sameEditor&&shelterDraft&&shelterSession===session){
     const key=owns(LUXURY_SHELTERS,item.id)?'type':owns(SHELTER_DECOR,item.id)?'decor':null;
     if(key){
      shelterDraft[key]=item.id;
      if(key==='type'&&!ownsShelterDecor(shelterDraft.decor))shelterDraft.decor='none';
      if(key==='decor'&&!ownsShelterType(shelterDraft.type))shelterDraft.type=effectiveShelter().type;
      setShelterStatus('Ya está en tu colección. Pulsa Aplicar para guardarlo.');
     }else setShelterStatus(item.repeatable?'Paquete confirmado. Ya está en tu mochila.':'Ya está en tu colección. Puedes equiparlo ahora.');
    }else toast(item.repeatable?'🎒 Paquete confirmado en tu mochila.':'⭐ Compra confirmada en tu colección.');
   }else if(sameEditor)setShelterStatus(confirmation==='refunded'?'El pago se ha devuelto.':'Confirmación pendiente. Si ves un cargo, no pagues otra vez: consulta /paysupport.');
   finish();if(showDinoOrders&&shelterDraft)void loadDinoOrderHistory();
  });
 }catch(e){setShelterStatus(e.message||'La tienda no está disponible.');finish();}
}
function bindShelterEditor(){
 $('#chooseShelter')?.addEventListener('click',()=>openShelterEditor());
 $('#gameShopShortcut')?.addEventListener('click',()=>openShelterEditor('shop'));
 $('#shelterShopFilters')?.addEventListener('click',e=>{
  const f=e.target.closest('button[data-shop-filter]');if(!f||!shelterDraft)return;
  dinoShopFilter=f.dataset.shopFilter;dinoShopPreview=null;shelterDraftShopPreview=false;renderShelterEditor();
 });
 $('#homeTreeAction')?.addEventListener('click',()=>useHomeTree());
 $('#gardenNookAction')?.addEventListener('pointerdown',()=>{if(sceneRef?.gardenNook?.run?.phase==='rest')joinGardenNook();});
 $('#gardenNookAction')?.addEventListener('click',()=>useGardenNook());
 $('#shelterSpainFlag')?.addEventListener('change',e=>{if(shelterDraft){shelterDraft.flag=e.target.checked?'ES':'';renderShelterEditor();}});
 $('#shelterSignText')?.addEventListener('input',e=>{if(shelterDraft&&ownsShelterProduct('house_sign')){shelterDraft.sign=e.target.value;renderShelterEditor();if(shelterDraft.sign&&!dinoHouseSign(shelterDraft.sign))setShelterStatus('Usa un nombre corto sin enlaces ni símbolos extraños.');else setShelterStatus('');}});
 $('#shelterSignShop')?.addEventListener('click',()=>{setShelterTab('shop');dinoShopFilter='design';renderShelterEditor();requestAnimationFrame(()=>$('#shelterShopItems [data-shelter-sku="house_sign"]')?.scrollIntoView?.({block:'nearest'}));});
 $('#closeShelter')?.addEventListener('click',closeShelterEditor);
 $('#applyShelter')?.addEventListener('click',applyShelterEdit);
 $('#shelterShowOrders')?.addEventListener('click',toggleDinoOrderHistory);
 $('#shelterOrdersRefresh')?.addEventListener('click',loadDinoOrderHistory);
 $('#shelterHub')?.addEventListener('click',event=>{
  if(event.target.id==='shelterHub'){closeShelterEditor();return;}
  const btn=event.target.closest('button[data-shelter-key]');
  if(!shelterDraft||!btn||btn.disabled)return;
  shelterDraft[btn.dataset.shelterKey]=btn.dataset.shelterValue;
  setShelterStatus('');renderShelterEditor();
 });
}
function toggleMobileActions(group=false,focus=false){
 const toolbar=$('#actionToolbar'),drawer=$('#actionDrawer'),tabs=$('#actionTabs');
 if(!toolbar||!drawer||!tabs)return;
 const candidates=Array.from(tabs.querySelectorAll('button[data-action-tab]'));
 const previous=candidates.find(b=>b.getAttribute('aria-expanded')==='true');
 const room=toolbar.dataset.layout==='room';
 const selected=room?null:candidates.find(b=>b.dataset.actionTab===(group||'care'));
 tabs.hidden=room;
 if(group&&selected){touchDirection=0;resetEdgeSteering();if(sceneRef)sceneRef.petTouch=null;}
 toolbar.classList.toggle('actions-open',Boolean(selected&&selected.dataset.actionTab!=='care'));
 drawer.hidden=!room&&!selected;
 for(const button of candidates){
  const active=button===selected,section=document.getElementById(button.getAttribute('aria-controls'));
  button.setAttribute('aria-expanded',String(active));if(section)section.hidden=!room&&!active;
 }
 syncCareCommandHints();
 if(selected){drawer.scrollTop=0;drawer.scrollLeft=0;}
 const controls=$('#gameControls');if(controls&&selected!==previous)controls.scrollTop=0;
 if(focus&&!group)previous?.focus();
 syncTelegramBackButton();
}
function mobileActionsOpen(){return $('#actionToolbar')?.classList.contains('actions-open')??false;}
$('#actionTabs')?.addEventListener('click',event=>{
 const tab=event.target.closest('button[data-action-tab]');if(!tab)return;
 toggleMobileActions(tab.getAttribute('aria-expanded')==='true'?false:tab.dataset.actionTab);
});
$('#actionDrawer')?.addEventListener('click',event=>{
 const b=event.target.closest('button[id]');
 if(b&&!(neighborhood?.ball&&b.id==='ball')&&mobileActionsOpen()&&!$('#actionTabs [data-action-tab="social"][aria-expanded="true"]'))toggleMobileActions(false);
});
$('#actionToolbar')?.addEventListener('click',event=>{
 if(event.target.closest('[data-primary-action]')&&mobileActionsOpen())toggleMobileActions(false);
});
$('#scene')?.addEventListener('pointerdown',e=>{if(!e.target.closest?.('#moveLeft,#moveRight')&&mobileActionsOpen())toggleMobileActions(false);},{passive:true});
function hasDinoDetailPanel(){return $('#capuSettings')?.hidden===false||$('#dinoRoadChallenge')?.hidden===false||$('#streetMailbox')?.hidden===false||$('#dinoConnectionPanel')?.hidden===false||isCoopFossilOpen()||isTttBoardOpen()||isRpsPanel()||isCoopStepsPanel()||$('#plotVisitConfirm')?.hidden===false||$('#fossilPartners')?.hidden===false||$('#fossilPanel')?.hidden===false||$('#caveMemoryPanel')?.hidden===false||$('#dinoDestinations')?.hidden===false||$('#dinoPlanPanel')?.hidden===false||$('#needsPanel')?.hidden===false||$('#dinoMissionsPanel')?.hidden===false||$('#festivalPanel')?.hidden===false||$('#plotGuestPanel')?.hidden===false;}
function hasDinoBackLayer(){
 return !!(rexRallyUi.active()||decorMode()||sceneRef?.hillRace||hasDinoDetailPanel()||plazaOpen||
  $('#privateChatOverlay')?.hidden===false||$('#socialHub')?.hidden===false||
  $('#shelterHub')?.hidden===false||mobileActionsOpen());
}
function handleTelegramBack(){
 if(hasDinoBackLayer()){handleAppBack();return;}
 // A stale native event must still close the mini app, not move the pet.
 if(gameStarted)saveProgress();
 syncTelegramBackButton();window.Telegram?.WebApp?.close?.();
}
function syncTelegramBackButton(){
 const back=window.Telegram?.WebApp?.BackButton;
 if(!back)return;
 if(hasDinoBackLayer())back.show();else back.hide();
 if(!backButtonBound){back.onClick(handleTelegramBack);backButtonBound=true;}
}
let chatNoticeOp=null,chatNoticeValue=null;
const chatNoticeControls={generalChatNotices:'enabled',privateChatNotices:'private_enabled'};
function setChatAlertUI(value,status){
 if(value)chatNoticeValue=value;
 const options=$('#chatNoticesOptionsStatus'),note=$('#chatBotAlertStatus');
 for(const [id,key] of Object.entries(chatNoticeControls)){
  const input=$('#'+id);if(input&&chatNoticeValue)input.checked=chatNoticeValue[key]===true;
 }
 if(note)note.textContent=status||(chatNoticeValue?.enabled?'Activado · '+countryWorldName(chatNoticeValue.country)+' · máximo 1 cada 10 min.':'Un aviso como máximo cada 10 minutos.');
 if(options)options.textContent=status||'Puedes desactivar cada aviso por separado.';
}
function setChatNoticeControls(enabled){
 for(const id of Object.keys(chatNoticeControls)){const input=$('#'+id);if(input)input.disabled=!enabled;}
}
function loadChatAlerts(){
 if(chatNoticeOp)return;
 if(!capuOnlineAccount()){setChatAlertUI(null,'Conecta tu cuenta para gestionar los avisos.');return;}
 setChatNoticeControls(false);
 chatNoticeOp=socialApi('/api/social/chat-alerts').then(value=>{setChatAlertUI(value);})
  .catch(()=>setChatAlertUI(null,'No pude cargar los avisos. Vuelve a abrir este menú.'))
  .finally(()=>{chatNoticeOp=null;setChatNoticeControls(!!chatNoticeValue);});
}
for(const [id,key] of Object.entries(chatNoticeControls))$('#'+id)?.addEventListener('change',event=>{
 if(chatNoticeOp||!chatNoticeValue)return;
 setChatNoticeControls(false);const wanted=event.target.checked;
 chatNoticeOp=socialApi('/api/social/chat-alerts',{[key]:wanted}).then(value=>setChatAlertUI(value))
 .catch(()=>setChatAlertUI(chatNoticeValue,'No se guardó el cambio. Vuelve a intentarlo.'))
 .finally(()=>{setChatNoticeControls(true);chatNoticeOp=null;});
});
function requestCountryChatHistory(){
 if(liveRoom===WORLD_LIVE_REQUEST&&liveRosterReady())sendPlazaGame({type:'country_chat_history',retry:currentCountryChatRetry()?.id});
}
function openPlazaChat(){
 closePrivateChat();
 const overlay=$('#plazaChatOverlay');closeSocialHub();if(!overlay)return;
 plazaOpen=true;showDinoChat(overlay);countryChatStatus('');syncCountryChatSend();$('#chatLog')?.classList.add('visible');loadChatAlerts();requestCountryChatHistory();
 if(liveRoom!=='world:dinomundo'||liveSocket?.readyState!==1){connectLive('world:dinomundo');}
 syncTelegramBackButton();
}
setInterval(()=>{if(plazaOpen&&liveRosterReady())requestCountryChatHistory();},12000);
function closePlazaChat(){
 const overlay=$('#plazaChatOverlay');hideDinoChat(overlay);plazaOpen=false;syncTelegramBackButton();
}
function closeSocialHub(){resetPlotSeen();requestedPublicEntry=false;const hub=$('#socialHub');if(hub)hub.hidden=true;dockSocialGameBar();syncTelegramBackButton();}
function handleAppBack(){
 if($('#capuSettings')?.hidden===false){closeCapuSettings();return;}
 if(roadChallenge){closeRoadChallenge();return;}
 if(rexRallyUi.active()){rexRallyUi.dismiss();return;}
 if($('#streetMailbox')?.hidden===false){closeStreetMailbox();return;}
 if(decorMode()){closeRoomDecor();return;}
 if($('#dinoConnectionPanel')?.hidden===false){closeDinoConnection();return;}
 if($('#plotVisitConfirm')?.hidden===false){closePlotConfirm();return;}
 if(isCoopFossilOpen()){closeCoopFossilGame();return;}
 if(isTttBoardOpen()){exitTttBoard();return;}
 if(isRpsPanel()||isCoopStepsPanel()){exitRoundPanel();return;}
 if($('#fossilPartners')?.hidden===false){closeFossilPartners(true);return;}
 if($('#fossilPanel')?.hidden===false){closeFossilDig();return;}
 if($('#caveMemoryPanel')?.hidden===false){closeCaveMemory();return;}
 if($('#dinoDestinations')?.hidden===false){closeDinoDestinations();return;}
 if($('#dinoPlanPanel')?.hidden===false){closeDinoPlanPanel();return;}
 if($('#plotGuestPanel')?.hidden===false){closeGuestNote();return;}
 if($('#dinoMissionsPanel')?.hidden===false){closeDailyMissions();return;}
 if($('#needsPanel')?.hidden===false){closeNeedsPanel();return;}
 if($('#festivalPanel')?.hidden===false){closeFestivalPanel();return;}
 if($('#privateChatOverlay')?.hidden===false){closePrivateChat();return;}
 if($('#shelterHub')?.hidden===false){closeShelterEditor();return;}
 if(plazaOpen){closePlazaChat();return;}
 if(!$('#socialHub')?.hidden){closeSocialHub();return;}
 if(mobileActionsOpen()){toggleMobileActions(false,true);return;}
 if(sceneRef?.hillRace){stopHillRace(sceneRef);return;}

}
window.addEventListener('keydown',e=>{
 if((e.key==='Escape'||e.key==='Backspace'&&!dinoTextControl(e.target))&&hasDinoBackLayer()){
  e.preventDefault();handleAppBack();
 }
});
window.addEventListener('popstate',()=>{
 if(hasDinoBackLayer()){handleAppBack();history.pushState({dinomundo:true},'','#capurex');}
});
history.pushState({dinomundo:true},'','#capurex');

bindShelterEditor();
$('#petChat').addEventListener('click',()=>openSocialHub('pet'));
$('#socialClose').addEventListener('click',closeSocialHub);$('#plazaClose').addEventListener('click',closePlazaChat);$('#useRoomSofa')?.addEventListener('click',useRoomSofa);$('#useRoomLamp')?.addEventListener('click',toggleRoomLamp);$('#homeDecorToggle').addEventListener('click',openRoomDecor);$('#homeDecorClose').addEventListener('click',closeRoomDecor);$('#roomDecorUndo').addEventListener('click',()=>decorateRoom('undo'));for(const button of document.querySelectorAll('[data-room-decor-tab]'))button.addEventListener('click',()=>{roomDecorTab=button.dataset.roomDecorTab;roomColorPicker=false;roomSlotReplace=-1;roomSlotStatus='';if(roomDecorTab==='designs')loadRoomSlots();$('#roomDecorChoices').scrollLeft=0;renderRoomDecorTools();});
$('#enterMyPlot').addEventListener('click',()=>openOnlineShortcut('friends'));

document.querySelectorAll('[data-social-tab]').forEach(b=>b.addEventListener('click',()=>{switchSocialTab(b.dataset.socialTab);if(b.dataset.socialTab==='players')loadFriends();if(b.dataset.socialTab==='pet')loadPetChat();}));
document.querySelectorAll('[data-care-request]').forEach(b=>b.addEventListener('click',()=>requestCare(b.dataset.careRequest)));
setInterval(()=>{if(liveSocket?.readyState===1)loadCareRequests();},15000);
setInterval(()=>{if(liveRoom===WORLD_LIVE_REQUEST&&liveSocket?.readyState===1&&(!onlineDaily||onlineDaily.day!==new Date().toISOString().slice(0,10)))loadOnlineDaily();},60000);
$('#petChatSend').addEventListener('click',sendPetChat);
document.querySelectorAll('[data-dino-question]').forEach(button=>button.addEventListener('click',()=>{
 const field=$('#petChatText');if(!field||field.value.trim()||$('#petChatSend')?.disabled)return;
 field.value=button.dataset.dinoQuestion;sendPetChat();
}));
$('#petChatText').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();sendPetChat();}});
$('#leaveHillRace')?.addEventListener('click',()=>stopHillRace());
$('#closeCaveMemory')?.addEventListener('click',()=>closeCaveMemory());
$('#closeFossils')?.addEventListener('click',closeFossilDig);
$('#fossilHint')?.addEventListener('click',giveFossilHint);
$('#fossilInvite')?.addEventListener('click',openFossilPartners);
$('#closeFossilPartners')?.addEventListener('click',()=>closeFossilPartners(true));
$('#fossilPlayAlone')?.addEventListener('click',()=>closeFossilPartners(true));
$('#fossilAgain')?.addEventListener('click',()=>{if(fossilDig?.done){startFossilDig();$('#fossilHint')?.focus();}});
$('#fossilTiles')?.addEventListener('click',e=>{const b=e.target.closest('button[data-fossil-tile]');if(b)pickFossilTile(Number(b.dataset.fossilTile));});
$('#caveMemoryRepeat')?.addEventListener('click',repeatCaveMemory);
$('#caveMemoryTiles')?.addEventListener('click',event=>{const b=event.target.closest('button[data-cave-crystal]');if(b)chooseCaveCrystal(b.dataset.caveCrystal);});
$('#zone')?.addEventListener('click',openDinoDestinations);
$('#closeDinoDestinations')?.addEventListener('click',()=>closeDinoDestinations());
$('#stopDinoMapTrip')?.addEventListener('click',stopDinoMapTrip);
$('#dinoMapDestinations')?.addEventListener('click',()=>selectDinoMapView(false));
$('#dinoGuideFilters')?.addEventListener('click',e=>{const b=e.target.closest('button[data-guide-filter]');if(b)setDinoGuideFilter(b.dataset.guideFilter);});
$('#dinoMapActivities')?.addEventListener('click',()=>selectDinoMapView(true));
$('#openGuideAlbum')?.addEventListener('click',()=>{
 const album=$('#dinoAlbum');if(!album)return;
 closeDinoDestinations(false);album.open=true;openNeedsPanel();album.querySelector('summary')?.focus();
});
$('#dinoMapGuide')?.addEventListener('click',e=>{const target=e.target.closest('button[data-map-guide]');if(target)useDinoMapGuide(target.dataset.mapGuide);});
$('#dinoDestinationList')?.addEventListener('click',e=>{const target=e.target.closest('button[data-destination]');if(target)goToDinoDestination(target.dataset.destination);});
$('#openDinoPlan')?.addEventListener('click',openDinoPlanPanel);
$('#dinoPlanPanel')?.addEventListener('click',event=>{if(event.target===event.currentTarget)closeDinoPlanPanel();});
$('#firstWalkDismiss')?.addEventListener('click',()=>{
 if(firstWalk?.steps!==FIRST_WALK_ALL||firstWalk.dismissed)return;
 firstWalk.dismissed=true;syncDinoOffer();saveProgress();
 $('#closeDinoPlan')?.focus({preventScroll:true});
});
$('#firstWalkToggle')?.addEventListener('click',()=>{
 if(firstWalk?.steps===FIRST_WALK_ALL)return;
 const wasOpen=!!firstWalk&&!firstWalk.hidden;
 if(firstWalk)firstWalk.hidden=wasOpen;
 else firstWalk={steps:0,hidden:false};
 syncDinoOffer();saveProgress();
});
$('#valleyPlanGo')?.addEventListener('click',applyValleyPlan);
$('#valleyTogetherGo')?.addEventListener('click',goToValleyTogether);
$('#valleyTogetherNear')?.addEventListener('click',approachValleyTogetherPeer);
$('#valleyTogetherPet')?.addEventListener('change',renderValleyTogether);
$('#valleyTogetherGames')?.addEventListener('click',event=>{
 const button=event.target.closest('button[data-valley-game]');if(button)chooseValleyTogetherGame(button.dataset.valleyGame);
});
bindRoadChallenges();bindPostcardGallery();
$('#dinoPostcardRoutes')?.addEventListener('click',e=>{const b=e.target.closest('button[data-postcard-route]');if(b&&!b.disabled)usePostcardStop(b.dataset.postcardRoute,b.dataset.postcardPlace);});
for(const [id,action] of [['dinoWishAction',acceptDinoWish],['dinoWishClose',()=>closeDinoWish()]]){
 const el=$('#'+id);el?.addEventListener('pointerdown',e=>e.stopPropagation());
 el?.addEventListener('click',e=>{e.stopPropagation();action();});
}
$('#dinoScoutClose')?.addEventListener('pointerdown' ,e=>e.stopPropagation());
$('#dinoScoutClose')?.addEventListener('click',e=>{e.stopPropagation();dismissDinoScout();});
$('#dinoPostcardShortcut')?.addEventListener('click',e=>{const b=e.currentTarget;captureAlbumPostcard(b.dataset.postcardPlace);});
$('#dinoMorePlanList')?.addEventListener('click',e=>{const b=e.target.closest('button[data-more-plan]');if(b&&!b.disabled)useMoreDinoPlan(b.dataset.morePlan);});
$('#valleyPlanSkip')?.addEventListener('click',()=>{const p=valleyRenderedPlan;if(!p)return;valleyGuide.choice={key:p.key,day:careCalendarDay()};finishValleyChoice(p.key,'skip');renderValleyPlan();});$('#closeDinoPlan')?.addEventListener('click',closeDinoPlanPanel);
$('#acceptDinoPlan')?.addEventListener('click',startDinoPlan);$('#skipDinoPlan')?.addEventListener('click',skipDinoPlan);
$('#openCapuSettings')?.addEventListener('click',e=>openCapuSettings('game',e.currentTarget));
$('#openCapuGuideFromPlan')?.addEventListener('click',e=>openCapuSettings('guide',e.currentTarget));
$('#chatOpenPreferences')?.addEventListener('click',e=>openCapuSettings('online',e.currentTarget));
$('#capuGuideFirstWalk')?.addEventListener('click',openCapuFirstWalk);
$('#closeCapuSettings')?.addEventListener('click',()=>closeCapuSettings());
$('#capuSettings')?.addEventListener('click',e=>{
 if(e.target===e.currentTarget){closeCapuSettings();return;}
 const tab=e.target.closest('[data-capu-settings]');if(tab)showCapuSettingsTab(tab.dataset.capuSettings);
});
$('#dinoAlbum')?.addEventListener('toggle',renderDinoAlbum);$('#openDinoNeeds')?.addEventListener('click',openNeedsPanel);$('#closeDinoNeeds')?.addEventListener('click',closeNeedsPanel);
$('#dinoSoundToggle')?.addEventListener('change',event=>{
 dinoSoundEnabled=event.target.checked;
 if(!dinoSoundEnabled){if(dinoAudioMaster)dinoAudioMaster.gain.value=0;stopDinoAmbience(true);stopScooterRoll(true);}
 try{localStorage.setItem(DINO_SOUND_STORAGE,dinoSoundEnabled?'on':'off');}catch(_){}
 syncDinoAudioSetting();
 if(dinoSoundEnabled)void openDinoAudio().then(ok=>{if(ok)playDinoSound('pet');else if(dinoSoundEnabled)$('#dinoSoundDetail').textContent='No pude activar el audio. Vuelve a tocar el interruptor.';});
});
syncDinoAudioSetting();
$('#dinoEffectsMode')?.addEventListener('change',event=>{
 const choice=event.target.value;if(!['auto','light','full'].includes(choice))return;
 dinoEffectsMode=choice;
 try{localStorage.setItem(DINO_EFFECTS_STORAGE,choice);}catch(_){}
 syncDinoEffectsSetting();
});
dinoEffectsMedia?.addEventListener?.('change',syncDinoEffectsSetting);
syncDinoEffectsSetting();
$('#dinoNeedDetails')?.addEventListener('click',event=>{const b=event.target.closest('button[data-need-key]');if(b)performDinoNeedShortcut(b);});
$('#openDailyMissions')?.addEventListener('click',openDailyMissions);$('#closeDailyMissions')?.addEventListener('click',closeDailyMissions);$('#goTreeMission')?.addEventListener('click',goToTreeMission);
$('#openDinoFestivals')?.addEventListener('click',openFestivalPanel);$('#closeDinoFestivals')?.addEventListener('click',closeFestivalPanel);
document.querySelectorAll('[data-festival-decor]').forEach(button=>button.addEventListener('click',()=>chooseFestivalDecoration(button.dataset.festivalDecor)));
$('#shareInvite')?.addEventListener('click',shareDinomundoTelegram);
$('#shareInviteOther')?.addEventListener('click',shareDinomundoOther);
$('#copyInvite')?.addEventListener('click',copyDinoInvite);
$('#inviteRetry')?.addEventListener('click',prepareDinoInvite);
$('#dinoHomeShortcut')?.addEventListener('click',addDinoHomeShortcut);
$('#welcomeHomeShortcut')?.addEventListener('click',addDinoHomeShortcut);
for(const id of ['#welcomeShortcutGuide','#dinoShortcutGuide'])$(id)?.addEventListener('click',openDinoShortcutGuide);
window.addEventListener('focus',()=>{if($('#inviteSocialPanel')?.hidden===false||$('#creation')?.hidden===false)syncDinoHomeShortcut();});
privacyControls.forEach(id=>$('#'+id)?.addEventListener('change',saveSocialSettings));$('#retryPrivacy')?.addEventListener('click',loadSocialSettings);
$('#liveSend').addEventListener('click',sendCountryChatText);
$('#liveText').addEventListener('input',()=>countryChatEdit++);
$('#liveText').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();sendCountryChatText();}});
$('#map').addEventListener('click',toggleMapRoute);

function setCreationLoading(loading){
 document.querySelectorAll('#nameInput,#start,[data-sex],[data-color]').forEach(control=>{control.disabled=loading;});
 const button=$('#start');
 if(button){button.textContent=loading?'☁️ Recuperando tu partida…':'✨ Comenzar aventura';button.setAttribute('aria-busy',String(loading));}
}
function renderDinoAdoption(load=true){
 const canvas=$('#previewSprite'),context=canvas?.getContext?.('2d');
 if(!context)return;
 makeDinoTexture(null,context);
 if(load)warmSelectedRex();
 canvas.setAttribute('aria-label','Vista previa: dinosaurio '+sex+', etapa '+ageInfo().stage.toLowerCase());
}
function reflectRestoredCreation(){
 $('#nameInput').value=petName;renderDinoAdoption();
 document.querySelectorAll('[data-sex]').forEach(x=>x.classList.toggle('selected',x.dataset.sex===sex));
 document.querySelectorAll('[data-color]').forEach(x=>x.classList.toggle('selected',x.dataset.color===color));
}
const capurexEntry=new URLSearchParams(location.search).get('capurex')==='1';
let capurexRestoreBlocked=false;
function capurexTransferInfo(message='',showLink=false){
 const box=$('#capurexTransfer'),status=$('#capurexTransferMessage'),former=$('#capurexTransferFormer');
 if(box)box.hidden=!message;if(status)status.textContent=message;if(former)former.hidden=!showLink;
}
async function capurexTransferRequest(payload){
 const tg=window.Telegram?.WebApp;
 if(!tg?.initData)return null;
 const r=await fetch('/api/game/save-transfer',{method:payload?'POST':'GET',headers:apiHeaders(),cache:'no-store',
  signal:globalThis.AbortSignal?.timeout?.(6000),...(payload?{body:JSON.stringify(payload)}:{})});
 return r.ok?await r.json():null;
}
function capurexCloudValue(key){
 return new Promise(resolve=>boundedCloudCall(done=>cloudGet(key,done),(err,raw)=>{
  if(err||!raw){resolve(null);return;}
  try{resolve(JSON.parse(raw));}catch(_){resolve(null);}
 }));
}
function capurexLocalValue(key){
 try{return JSON.parse(localStorage.getItem(key)||'null');}catch(_){return null;}
}
function capurexNewest(a,b,property){
 return (Number(a?.[property])||0)>(Number(b?.[property])||0)?a:b;
}
async function capurexSendPrevious(save){
 if(!save||!window.Telegram?.WebApp?.initData)return;
 const explicit=new URLSearchParams(location.search).has('traspaso');
 if(explicit)capurexTransferInfo('Copiando tu partida y tu refugio…');
 const keys=['dinomundo-home-decor-v1',...[0,1,2].map(roomSlotKey)];
 const remote=await Promise.all(keys.map(capurexCloudValue));
 const decor=capurexNewest(capurexLocalValue(keys[0]),remote[0],'editedAt');
 const slots=keys.slice(1).map((key,i)=>capurexNewest(readRoomSlot(localStorageSafe(key)),remote[i+1],'at'));
 const prefs={sound:localStorageSafe(DINO_SOUND_STORAGE),effects:localStorageSafe(DINO_EFFECTS_STORAGE)};
 const result=await capurexTransferRequest({save,decor,slots,prefs}).catch(()=>null);
 if(explicit)capurexTransferInfo(result?.ok?'Partida copiada. Ya puedes volver al bot de CapuRex y abrirla.':'No se pudo copiar. Cierra y vuelve a abrir esta pantalla para reintentar.');
}
function localStorageSafe(key){try{return localStorage.getItem(key);}catch(_){return null;}}
function capurexImportExtras(moved,hasNewSave,hasScopedLocal){
 const d=moved?.decor;
 try{
  if(d&&typeof d==='object'&&(!hasNewSave&&!hasScopedLocal||(Number(d.editedAt)||0)>homeDecorEditedAt)){
   restoreRoomDecor(d);const raw=JSON.stringify(decorSnapshot());
   localStorage.setItem('dinomundo-home-decor-v1',raw);
   if(telegramCloud()?.setItem)cloudSet('dinomundo-home-decor-v1',raw);
  }
  for(const [i,s] of (moved?.slots??[]).slice(0,3).entries()){
   const raw=s?JSON.stringify(s):null,valid=readRoomSlot(raw),current=readRoomSlot(localStorageSafe(roomSlotKey(i)));
   if(valid&&(!current||valid.at>current.at)){
    localStorage.setItem(roomSlotKey(i),raw);if(roomSlotsLoaded)roomSlots[i]=valid;
    // The new bot's pre-existing cloud slots are reconciled on the normal load path.
    if(!hasNewSave&&telegramCloud()?.setItem)cloudSet(roomSlotKey(i),raw);
   }
  }
  const prefs=moved?.prefs;
  if(!hasScopedLocal&&!localStorageSafe(DINO_SOUND_STORAGE)&&['on','off'].includes(prefs?.sound)){
   localStorage.setItem(DINO_SOUND_STORAGE,prefs.sound);dinoSoundEnabled=prefs.sound==='on';syncDinoAudioSetting();
  }
  if(!hasScopedLocal&&!localStorageSafe(DINO_EFFECTS_STORAGE)&&['auto','light','full'].includes(prefs?.effects)){
   localStorage.setItem(DINO_EFFECTS_STORAGE,prefs.effects);dinoEffectsMode=prefs.effects;syncDinoEffectsSetting();
  }
 }catch(_){}
}
function restoreCloudProgress(){
 if(capuSyncMode==='hold'){
  capurexRestoreBlocked=true;cloudRestorePending=false;setCreationLoading(false);
  capurexTransferInfo('No pude comprobar dónde está tu partida. Cierra y vuelve a abrir CapuRex; no se ha guardado otra partida.');
  const start=$('#start');if(start)start.disabled=true;
  document.querySelectorAll('#nameInput,[data-sex],[data-color]').forEach(x=>x.disabled=true);
  return;
 }
 if(capuSyncActive){void capuSyncRestore();return;}
 if(!cloudRestorePending)return;
 setCreationLoading(true);
 let primaryRaw=null;
 const bridge=capurexEntry?capurexTransferRequest().catch(()=>null):Promise.resolve(null);
 boundedCloudCall(done=>{
  if(!telegramCloud()?.getItem){done(new Error('Guardado de Telegram no disponible'));return;}
  cloudGet(CLOUD_SAVE_KEY,(err,value)=>{
   if(!cloudRestorePending)return;
   if(err){done(err);return;}
   primaryRaw=value||null;
   if(value){done(null,value);return;}
   cloudGet('dinomundo-save-v5',done);
  });
 },async(err,value)=>{
  try{
   const moved=await bridge;
   const remote=err?null:decodeSave(value);
   if(capurexEntry&&(!moved||moved.bot!=='capurex')){
    capurexRestoreBlocked=true;
    capurexTransferInfo('No he podido verificar tu partida. Cierra y vuelve a abrir CapuRex desde Telegram.');
    return;
   }
   const scoped=capurexEntry&&moved?.owner&&localStorageSafe('capurex-local-owner-v1')===moved.owner;
   const local=capurexEntry&&!scoped?null:localSave;
   const transfer=moved?.save?decodeSave(JSON.stringify(moved.save)):null;
   if(capurexEntry&&moved.existing&&!remote&&!transfer&&!local){
    capurexRestoreBlocked=true;
    capurexTransferInfo('Ya tienes una mascota. Abre tu partida anterior una vez para copiarla, luego vuelve a CapuRex.',true);
    return;
   }
   let candidate=capurexEntry?(remote??transfer):remote;
   if(capurexEntry&&remote&&transfer&&saveTime(transfer)>saveTime(remote)&&remote.name===transfer.name)candidate=transfer;
   if(err&&!candidate&&!local&&!(capurexEntry&&moved?.existing===false))throw err;
   if(capurexEntry&&localSave&&!local&&!candidate){
    // Never start from another account's browser copy.
    capurexRestoreBlocked=true;capurexTransferInfo('Esta sesión no coincide con la partida guardada en el dispositivo. Abre CapuRex con tu cuenta anterior.');
    return;
   }
   if(candidate&&(!local||local.cloudUnverified||saveTime(candidate)>=saveTime(local))){
    if(local?.cloudUnverified){
     try{localStorage.setItem('dinomundo-save-recovery-v1',JSON.stringify(local));}catch(_){}
    }
    const restored=local?mergeRecentPlacement(candidate,local):candidate;
    restoreSavedState(restored);if(hiddenAt)hiddenAt=Date.now();
    localSave=restored;localProgressLoaded=true;cacheProgress(JSON.stringify(restored));
   }
   if(capurexEntry){
    capurexImportExtras(moved,!!remote,!!scoped);
    if(moved?.owner)try{localStorage.setItem('capurex-local-owner-v1',moved.owner);}catch(_){}
   }else if(remote){
    const same=localSave?.name===remote.name&&localSave?.sex===remote.sex&&!localSave.cloudUnverified;
    void capurexSendPrevious(same&&saveTime(localSave)>saveTime(remote)?localSave:remote);
   }else if(new URLSearchParams(location.search).has('traspaso')){
    const checked=await capurexTransferRequest().catch(()=>null);
    if(localSave?.name&&checked?.profile?.name===localSave.name&&checked.profile.sex===(localSave.sex==='macho'?'male':'female'))void capurexSendPrevious(localSave);
    else capurexTransferInfo('No encuentro una copia de Telegram en esta sesión. Entra a jugar para guardarla y vuelve a abrir este enlace.');
   }
   verifiedCloudSave=primaryRaw;cloudWriteAllowed=!err;
   if(capuPilotMirror&&capurexEntry&&remote&&!err){
    void capuPilotMirror.mirrorVerified('game',value,{initial:true});
    const saveKeys=['dinomundo-home-decor-v1',...[0,1,2].map(roomSlotKey)];
    saveKeys.forEach((key,i)=>boundedCloudCall(done=>cloudGet(key,done),(failure,raw)=>{if(!failure&&raw)void capuPilotMirror.mirrorVerified(i?'design-'+i:'decor',raw,{initial:true});}));
   }
  }catch(error){
   cloudSaveUnverified=true;cloudWriteAllowed=false;console.warn('No se pudo verificar la copia de Telegram',error);
   toast('☁️ No se pudo recuperar el guardado de Telegram. La copia de Telegram no se modificará en esta sesión.');
   if(capurexEntry){capurexRestoreBlocked=true;capurexTransferInfo('No he podido abrir tu partida. Cierra CapuRex y vuelve a intentarlo.');}
  }finally{
   reflectRestoredCreation();cloudRestorePending=false;setCreationLoading(false);updateHud();
   if(capurexRestoreBlocked){$('#start').disabled=true;$('#start').textContent='Partida protegida';document.querySelectorAll('#nameInput,[data-sex],[data-color]').forEach(x=>x.disabled=true);}
   else maybeBootToFriendInbox();
  }
 });
}
function maybeBootToFriendInbox(){
 if(!capurexRestoreBlocked&&(bootToFriendInbox||bootToGeneralChat||bootToPrivateChat||bootToPublicPlaza)&&window.Telegram?.WebApp?.initData&&!cloudRestorePending&&localProgressLoaded&&!cloudSaveUnverified)void startGame();
}
function suspendProgress(){
 dismissDinoScout();closeDinoWish();closeRoadChallenge(false);
 stopDinoAmbience(true);stopScooterRoll(true);
 stopGardenNook();stopMudTrail();stopPteroTrail();stopLakeHerdWatch();stopDinoThermalProp();
 stopHillRace();if(isWaitingFossilInvite())closeCoopFossilGame();closeFossilPartners();closeCaveMemory(false);closeFossilDig(false);closeDinoDestinations(false);stopLakeStone();stopFireflyWatch();stopDinoMealVisual();stopDinoBowl();stopLitterCleaning();stopDinoWash();cancelNeighborGame();stopDinoReunion();stopRainTogether();if(sceneRef?.dinoPlanMotion)setMapRoute(null);clearDinoOffer();closeDinoPlanPanel();
 if(hiddenAt)return;
 saveProgress();reportPetSnapshot(true);if(capuSyncActive)capuSyncFlush();hiddenAt=Date.now();clearRegistrationRetry();
 if(canResumeLiveGame(liveGame)&&liveSocket?.readyState===1){
  try{liveSocket.close(1000,'Pausa de partida');}catch(_){}
 }
 if(sceneRef){sceneRef.jumpBufferedUntil=-Infinity;sceneRef.petTouch=null;}touchDirection=0;resetEdgeSteering();autoWalkDirection=0;autoWalkUntil=0;
}
function renewPublicWorldPresence(){
 if(liveRoom!==WORLD_LIVE_REQUEST||liveReplaced||liveSocket?.readyState!==1)return;
 // Messages received while hidden are ignored. Require a new welcome list instead of reusing stale peers.
 const old=liveSocket;liveSocket=null;liveSelf=null;
 for(const uid of Object.keys(peerSprites))removeRemotePeer(uid);
 livePeers={};liveMapSeen.clear();
 try{old.close(1000,'Volver al mundo');}catch(_){}
}
function resumeProgress(){
 if(hiddenAt){const since=hiddenAt;hiddenAt=0;careQuietUntil=Date.now()+14000;applyOfflineProgress(since);reportPetSnapshot(true);if(gameStarted){notePetInteraction();fetchSharedWeather();syncFestivalBadge();loadFestivalCalendar();if(onlineRegistered){renewPublicWorldPresence();connectLive(liveRoom);syncFriendEffects();loadFriendInbox();if(!chatNoticeValue)loadChatAlerts();void refreshPrivateInbox(true);loadPlotInbox(true);loadOnlineDaily();flushPickupQueue();}else ensureOnlineRegistration(true);}if(gameStarted)queueDinoReunion(sceneRef,Math.max(0,Date.now()-since));resumeClock=true;refreshMood();updateHud();if(gameStarted||localProgressLoaded)saveProgress();}
}
window.addEventListener('pagehide',()=>{suspendProgress();try{liveSocket?.close();}catch(_){}});
document.addEventListener('visibilitychange',()=>{if(document.hidden)suspendProgress();else resumeProgress();});
window.addEventListener('pageshow',resumeProgress);
document.querySelectorAll('[data-sex]').forEach(b=>b.addEventListener('click',()=>{if(cloudRestorePending)return;sex=b.dataset.sex;document.querySelectorAll('[data-sex]').forEach(x=>x.classList.toggle('selected',x===b));renderDinoAdoption();saveCreation();}));
document.querySelectorAll('[data-color]').forEach(b=>b.addEventListener('click',()=>{if(cloudRestorePending)return;color=b.dataset.color;document.querySelectorAll('[data-color]').forEach(x=>x.classList.toggle('selected',x===b));renderDinoAdoption();saveCreation();}));
renderDinoAdoption();
initDinoLookControls();
syncDinoHomeShortcut();
restoreCloudProgress();
maybeBootToFriendInbox();
$('#nameInput').value=petName;$('#nameInput').addEventListener('change',saveCreation);$('#nameInput').addEventListener('input',()=>{if(cloudRestorePending)return;petName=$('#nameInput').value.slice(0,16);saveCreation();});document.querySelectorAll('[data-sex]').forEach(x=>x.classList.toggle('selected',x.dataset.sex===sex));document.querySelectorAll('[data-color]').forEach(x=>x.classList.toggle('selected',x.dataset.color===color));

$('#capurexTransferFormer')?.addEventListener('click',event=>{const tg=window.Telegram?.WebApp;if(!tg?.openLink)return;try{tg.openLink(event.currentTarget.href);event.preventDefault();}catch(_){}});
