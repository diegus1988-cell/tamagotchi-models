const Phaser = window.Phaser;

const $ = (s) => document.querySelector(s);
let sex = 'macho', color = '#f28a27', petName = 'Dino', gameStarted = false;
const CREATION_KEY='tamagotchi-creation-v1';
let sceneRef, player, cursors, keys, apples, npcs = [], score = 0, lastHud = 0, lastBlink = 0, lastSave = 0, isSleeping = false, touchDirection = 0, lastAgeStage = '', bornAt = Date.now();
const SAVE_KEY='dinomundo-save-v5';
let localProgressLoaded=false,localSave=null,cloudRestorePending=false,cloudWriteAllowed=false,hiddenAt=0,resumeClock=false;
const CLOUD_SAVE_KEY='dinomundo-save-v6', CLOUD_TIMEOUT=8000, BED_SLEEP_X=1725;
let verifiedCloudSave=null, cloudSaveInFlight=false, queuedCloudSave=null, cloudSaveUnverified=false;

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
const LITTER_X=1325,POTTY_INTERVAL=2*3600000;let poopCount=0,nextPottyAt=Date.now()+POTTY_INTERVAL;
let inventory=0, actionLock=false, crouching=false, currentMood='Contento', moodIcon=null, nextPetThought=0, pendingChallenge=null,outgoingChallenge=null;
let homeInside=false,homeReturnX=1600,localWeather=null,weatherCoords=null,weatherClouds=[],rainStreaks=[],weatherTimer=null,homeDecor={rug:true,plant:true,lamp:true,toy:true,shelf:true},homeDecorPositions={rug:{x:1600,y:423},plant:{x:1390,y:400},lamp:{x:1830,y:287},toy:{x:1500,y:407},shelf:{x:1435,y:303}},autoShelterAt=0,seekingShelter=false;
let nextAutoJump=0,nextAutoBehavior=0,nextBlinkAt=0,autoWalkDirection=0,autoWalkUntil=0,savedWorldX=110,lastActivity='idle',gems=0,dailyQuest=null,liveSocket=null,liveRoom='world:dinomundo',plotReturnX=null,plotReturnY=null,livePeers={},peerSprites={},liveRetry=null,lastNetSend=0,lastNetX=-1,lastNetY=-1,lastNetState='',lastNetFacing=null,lastNetCrouching=null,specialAnim='',specialAnimUntil=0,onlineRegistered=false,lastNearbyNpc='';

const WEATHER_LABELS={0:'☀️ Despejado',1:'🌤️ Poco nuboso',2:'⛅ Parcialmente nublado',3:'☁️ Nublado',45:'🌫️ Niebla',48:'🌫️ Niebla',51:'🌦️ Llovizna',53:'🌦️ Llovizna',55:'🌧️ Llovizna intensa',56:'🌧️ Llovizna helada',57:'🌧️ Llovizna helada',61:'🌧️ Lluvia',63:'🌧️ Lluvia',65:'🌧️ Lluvia fuerte',66:'🌧️ Lluvia helada',67:'🌧️ Lluvia helada',71:'❄️ Nieve',73:'❄️ Nieve',75:'❄️ Nevada intensa',77:'❄️ Granizo',80:'🌦️ Chubascos',81:'🌧️ Chubascos',82:'⛈️ Chubascos fuertes',85:'🌨️ Nieve',86:'🌨️ Nevada',95:'⛈️ Tormenta',96:'⛈️ Tormenta con granizo',99:'⛈️ Tormenta fuerte'};
async function fetchLocalWeather(){
 if(!weatherCoords)return;
 try{
  const {latitude,longitude}=weatherCoords;
  const url='https://api.open-meteo.com/v1/forecast?latitude='+latitude+'&longitude='+longitude+'&current=temperature_2m,relative_humidity_2m,is_day,precipitation,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m&timezone=auto';
  const response=await fetch(url);if(!response.ok)throw Error('Servicio meteorológico no disponible');
  const data=await response.json();localWeather=data.current;localWeather.timezone=data.timezone;
  sceneRef?.applyLocalWeather(localWeather);maybeSeekShelter();
  const label=WEATHER_LABELS[localWeather.weather_code]||'🌤️ Tiempo local';
  const hud=$('#weatherHud');if(hud)hud.textContent=label+' · '+Math.round(localWeather.temperature_2m)+'°C · 💨 '+Math.round(localWeather.wind_speed_10m)+' km/h';
 }catch(e){const hud=$('#weatherHud');if(hud)hud.textContent='🌍 Tiempo local no disponible';console.warn('Weather:',e);}
}
function activateLocalWeather(){
 if(!navigator.geolocation){toast('Este navegador no permite consultar la ubicación.');return;}
 const hud=$('#weatherHud');if(hud)hud.textContent='📍 Consultando tu ubicación…';
 navigator.geolocation.getCurrentPosition(async pos=>{
  weatherCoords={latitude:pos.coords.latitude,longitude:pos.coords.longitude};
  await fetchLocalWeather();
  if(weatherTimer)clearInterval(weatherTimer);weatherTimer=setInterval(fetchLocalWeather,15*60*1000);
  toast('🌦️ Clima real de tu ubicación activado.');
 },err=>{if(hud)hud.textContent='🌍 Activa el permiso de ubicación para ver tu clima';toast('No tengo permiso de ubicación. Actívalo en los permisos del navegador.');},{enableHighAccuracy:false,timeout:12000,maximumAge:10*60*1000});
}

const HOME_DECOR_LABELS={rug:'🧶 Alfombra',plant:'🪴 Planta',lamp:'💡 Lámpara',toy:'🧸 Juguete',shelf:'📚 Estantería'};
function migrateHomeDecorPositions(){Object.keys(homeDecorPositions).forEach(k=>{const p=homeDecorPositions[k];if(p&&Number(p.x)>12000){p.x-=12050;}});}
function loadHomeDecor(){
 try{const saved=JSON.parse(localStorage.getItem('dinomundo-home-decor-v1')||'null');if(saved){homeDecor={...homeDecor,...(saved.items||saved)};if(saved.positions)homeDecorPositions={...homeDecorPositions,...saved.positions};}}catch(_){}
 migrateHomeDecorPositions();
 if(telegramCloud()?.getItem)cloudGet('dinomundo-home-decor-v1',(err,value)=>{if(!err&&value){try{const saved=JSON.parse(value);homeDecor={...homeDecor,...(saved.items||saved)};if(saved.positions)homeDecorPositions={...homeDecorPositions,...saved.positions};migrateHomeDecorPositions();localStorage.setItem('dinomundo-home-decor-v1',JSON.stringify({items:homeDecor,positions:homeDecorPositions}));sceneRef?.renderHomeDecor();updateHomeDecorUI();}catch(_){}}});
}
function saveHomeDecor(){
 const value=JSON.stringify({items:homeDecor,positions:homeDecorPositions});try{localStorage.setItem('dinomundo-home-decor-v1',value);}catch(_){}
 if(telegramCloud()?.setItem)cloudSet('dinomundo-home-decor-v1',value);
 sceneRef?.renderHomeDecor();updateHomeDecorUI();
}
function updateHomeDecorUI(){
 updateHomeCareUI();
 const panel=$('#homeDecorPanel');if(panel&&!homeInside){panel.hidden=true;panel.classList.remove('expanded');}const toggle=$('#homeDecorToggle');if(toggle)toggle.hidden=!homeInside;
 Object.keys(HOME_DECOR_LABELS).forEach(key=>{const b=$('[data-home-decor="'+key+'"]');if(b){b.textContent=HOME_DECOR_LABELS[key]+' '+(homeDecor[key]?'✓':'＋');b.classList.toggle('selected',!!homeDecor[key]);}});
}
function toggleHomeDecor(key){if(!Object.prototype.hasOwnProperty.call(homeDecor,key))return;if(!homeInside){toast('Entra en tu casa para decorarla.');return;}homeDecor[key]=!homeDecor[key];saveHomeDecor();toast(homeDecor[key]?'✨ '+HOME_DECOR_LABELS[key]+' colocado.':'📦 '+HOME_DECOR_LABELS[key]+' guardado.');}
function maybeSeekShelter(){
 if(!localWeather||homeInside||isSleeping||seekingShelter||Date.now()<autoShelterAt||!player||!sceneRef)return;
 const code=Number(localWeather.weather_code||0),wind=Number(localWeather.wind_speed_10m||0);
 const dangerous=[65,67,75,82,86,95,96,99].includes(code)||wind>=55;
 if(!dangerous)return;
 const distance=Math.abs(player.x-1600);
 if(distance>2200){toast('⛈️ '+petName+' busca refugio. La casa está lejos; vuelve hacia el valle.');autoShelterAt=Date.now()+10*60*1000;return;}
 seekingShelter=true;autoShelterAt=Date.now()+10*60*1000;touchDirection=0;toast('⛈️ ¡Mal tiempo! '+petName+' corre a refugiarse en casa.');
 if(player.anims?.exists('dino-run'))player.anims.play('dino-run',true);
 const duration=Math.max(900,Math.min(6500,distance*2.4));
 sceneRef.tweens.add({targets:player,x:1600,duration,ease:'Sine.easeInOut',onUpdate:()=>{player.setFlipX(player.x>1600);},onComplete:()=>{seekingShelter=false;if(player?.active){player.setPosition(1600,GROUND_Y-42);enterOrLeaveHome();}}});
}

function enterOrLeaveHome(){
 if(!player||!sceneRef)return;
 if(homeInside){
  if(sceneRef.bedWalk){sceneRef.bedWalk.stop();sceneRef.bedWalk=null;}if(isSleeping)wakeUp();homeInside=false;document.querySelector('#game')?.classList.remove('home-mode');sceneRef.homeExterior?.setVisible(true);sceneRef.homeInterior?.setVisible(false);sceneRef.renderHomeDecor?.();player.body?.setAllowGravity(true);player.setPosition(homeReturnX,GROUND_Y-42);player.body?.reset(homeReturnX,GROUND_Y-42);player.setVelocity(0,0);player.setAcceleration(0,0);player.setBounce(0);player.setDragX(1050);
  sceneRef.cameras.main.setBounds(0,0,WORLD_W,GROUND_Y+180);$('#home').textContent='🏡 Mi casa';$('#home').classList.toggle('home-active',false);toast('🌿 Has salido al valle.');updateHomeDecorUI();saveProgress();
 }else{
  homeReturnX=player.x;homeInside=true;document.querySelector('#game')?.classList.add('home-mode');isSleeping=false;player.setPosition(1600,GROUND_Y-62);player.body?.setAllowGravity(false);player.body?.setBounce(0);player.body?.setVelocity(0,0);player.body?.setAcceleration(0,0);player.body?.reset(1600,GROUND_Y-62);sceneRef.homeExterior?.setVisible(false);sceneRef.homeInterior?.setVisible(true);sceneRef.renderHomeDecor?.();
  sceneRef.cameras.main.setBounds(1260,0,680,GROUND_Y+180);$('#home').textContent='🚪 Salir';$('#home').classList.toggle('home-active',true);$('#rest').textContent='🌙 Dormir';sceneRef.renderHomeDecor?.();toast('🏡 Bienvenido a tu refugio. Aquí estás protegido del tiempo.');updateHomeDecorUI();saveProgress();
 }
}

loadHomeDecor();
function initDailyQuest(){const day=new Date().toISOString().slice(0,10),tasks=[{kind:'apples',title:'Recoge 5 manzanas',target:5},{kind:'greet',title:'Saluda a 2 dinosaurios',target:2},{kind:'explore',title:'Descubre 3 regiones',target:3}];try{const old=JSON.parse(localStorage.getItem('dinomundo-daily-v1')||'null');if(old&&old.day===day){dailyQuest=old;return;}}catch(_){}const task=tasks[Math.floor(Date.now()/86400000)%tasks.length];dailyQuest={day:day,kind:task.kind,title:task.title,target:task.target,progress:0,claimed:false,visited:[]};saveDaily();}
function saveDaily(){if(dailyQuest)localStorage.setItem('dinomundo-daily-v1',JSON.stringify(dailyQuest));}
function updateDaily(){const el=$('#daily');if(el&&dailyQuest)el.textContent=dailyQuest.claimed?'🏆 ¡Misión diaria completada!':'🎯 '+dailyQuest.title+' · '+dailyQuest.progress+'/'+dailyQuest.target;}
function progressDaily(kind){if(!dailyQuest||dailyQuest.claimed||dailyQuest.kind!==kind)return;dailyQuest.progress=Math.min(dailyQuest.target,dailyQuest.progress+1);if(dailyQuest.progress>=dailyQuest.target){dailyQuest.claimed=true;gems+=5;score+=10;toast('🏆 ¡Misión completada! +5 gemas y +10 puntos.');saveProgress();}saveDaily();updateDaily();}
function updateHomeCareUI(){
 const btn=$('#cleanHome');if(btn){btn.hidden=!homeInside;btn.style.display=homeInside?'':'none';btn.textContent=poopCount?'🧹 Limpiar casa ('+poopCount+')':'🧹 Limpiar casa';}
 sceneRef?.litterWaste?.forEach((obj,i)=>obj.setVisible(i<poopCount));
 sceneRef?.litterStatus?.setText(poopCount?'💩 '+poopCount+' · Limpiar':'Arena limpia');
}
function cleanHouse(){
 if(!homeInside||!player||!sceneRef)return;
 if(!poopCount){toast('✨ Tu casa ya está limpia.');return;}
 poopCount=0;meters.happiness=Math.min(100,meters.happiness+12);lastActivity='cleanHome';
 showPetThought('💚');updateHud();refreshMood();saveProgress();toast('🧹 ¡Casa y arena limpias! '+petName+' está más contento.');
}
function addLitterWaste(now=Date.now()){
 if(poopCount>=5){nextPottyAt=now+POTTY_INTERVAL;return;}
 poopCount++;nextPottyAt=now+POTTY_INTERVAL;
 updateHomeCareUI();showPetThought('💩');toast('💩 '+petName+' ha usado su caja de arena.');saveProgress();
}
function applyOfflineProgress(savedAt,now=Date.now()){
 const elapsed=Math.max(0,Math.min(30*86400000,now-(Number(savedAt)||now)))/60000;
 if(!elapsed)return;
 const sleeping=isSleeping;
 if(homeInside&&!sleeping&&now>=nextPottyAt){const due=1+Math.floor((now-nextPottyAt)/POTTY_INTERVAL);poopCount=Math.min(5,poopCount+due);nextPottyAt=now+POTTY_INTERVAL;}
 meters.hunger=Math.max(0,meters.hunger-elapsed*(sleeping?.04:.10));
 meters.thirst=Math.max(0,meters.thirst-elapsed*(sleeping?.06:.14));
 meters.clean=Math.max(0,meters.clean-elapsed*(sleeping?.02:.035));
 meters.happiness=Math.max(0,meters.happiness-elapsed*((sleeping?.015:.04)+(homeInside?poopCount*.012:0)));
 meters.energy=sleeping?Math.min(100,meters.energy+elapsed*.4):Math.max(0,meters.energy-elapsed*.05);
}
function restoreSavedState(s){
 if(!s||typeof s!=='object'||!s.meters||!Number.isFinite(Number(s.bornAt)))return false;
 score=Math.max(0,Number(s.score)||0);inventory=Math.max(0,Number(s.inventory)||0);
 bornAt=Number(s.bornAt)>0?Number(s.bornAt):Date.now();
 for(const k of Object.keys(meters)){const v=Number(s.meters[k]??meters[k]);if(Number.isFinite(v))meters[k]=Math.max(0,Math.min(100,v));}
 isSleeping=!!s.isSleeping;homeInside=isSleeping||!!s.homeInside;
 poopCount=Math.max(0,Math.min(5,Math.floor(Number(s.poopCount)||0)));nextPottyAt=Number(s.nextPottyAt)>0?Number(s.nextPottyAt):Date.now()+POTTY_INTERVAL;
 lastActivity=String(s.lastActivity||(isSleeping?'sleep':'idle'));
 homeReturnX=Math.max(110,Math.min(WORLD_W-120,Number(s.homeReturnX)||1600));
 savedWorldX=Math.max(110,Math.min(WORLD_W-120,Number(s.worldX)||110));gems=Math.max(0,Number(s.gems)||0);
 if(s.name)petName=String(s.name).slice(0,16);if(s.sex==='hembra'||s.sex==='macho')sex=s.sex;
 if(/^#[0-9a-f]{6}$/i.test(s.color||''))color=s.color;
 applyOfflineProgress(s.savedAt);return true;
}
function loadProgress(){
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
function saveProgress(){
 if(cloudRestorePending||hiddenAt)return;
 const data={version:10,homeInside,poopCount,nextPottyAt,name:petName,sex,color,score,inventory,bornAt,meters,worldX:homeInside?homeReturnX:(player?.x??savedWorldX),homeReturnX,isSleeping,lastActivity,gems,savedAt:Date.now()};
 const raw=JSON.stringify(data);cacheProgress(cloudSaveUnverified?JSON.stringify({...data,cloudUnverified:true}):raw);queueCloudSave(raw);
}
function saveCreation(){
 if(cloudRestorePending)return;
 const input=$('#nameInput');petName=(input?.value??petName).trim().slice(0,16)||'Dino';
 const data=JSON.stringify({name:petName,sex,color,updatedAt:Date.now()});
 try{localStorage.setItem(CREATION_KEY,data);}catch(e){console.warn('No se pudo guardar la configuración local',e);}
 saveProgress();
}
function ageInfo(){const days=Math.floor(Math.max(0,Date.now()-bornAt)/86400000);const stage=days<3?'Bebé':days<10?'Joven':days<35?'Adulto':'Anciano';const nextStageDays=days<3?3-days:days<10?10-days:days<35?35-days:null;const scale=days<3?.9+(days*.025):days<10?.975+(days-3)*.022:days<35?1.13+Math.min(.09,(days-10)*.0037):1.22;const activity=stage==='Bebé'?'curioso':stage==='Joven'?'juguetón':stage==='Adulto'?'equilibrado':'tranquilo';return {days,stage,scale,nextStageDays,activity};}
const WORLD_W = 14000, GROUND_Y = 440;
loadProgress();
cloudRestorePending=!!telegramCloud()?.getItem;
initDailyQuest();

function hexColor(hex) { return Number.parseInt(hex.replace('#',''),16); }
function makeDinoTexture(scene) {
  // Modelo renovado: dinosaurio bebé naranja, volumétrico y expresivo.
  const fw=160,fh=144,cols=6,rows=10;
  const sheet=scene.textures.createCanvas('dino',fw*cols,fh*rows);
  const ctx=sheet.getContext();
  const ageStage=ageInfo().stage;
  const original=parseInt(color.slice(1),16),fade=ageStage==='Anciano'?.22:0;
  const base='#'+[original>>16&255,original>>8&255,original&255].map(v=>Math.round(v*(1-fade)+165*fade).toString(16).padStart(2,'0')).join('');
  const rgb=parseInt(base.slice(1),16),r=(rgb>>16)&255,g=(rgb>>8)&255,b=rgb&255;
  const light='rgb('+Math.min(255,r+55)+','+Math.min(255,g+55)+','+Math.min(255,b+55)+')';
  const dark='rgb('+Math.max(0,r-62)+','+Math.max(0,g-62)+','+Math.max(0,b-62)+')';
  const belly='#ffe8b5',bellyShade='#d9ad78',ink='#633b2c';
  const headScale=({Bebé:1.10,Joven:1.05,Adulto:1.02,Anciano:1.02})[ageStage];
  const bodyScale=({Bebé:.90,Joven:1.00,Adulto:1.12,Anciano:1.06})[ageStage];
  const spotColor=sex==='hembra'?'#b85c37':'#a94f2c';
  function blob(x,y,rx,ry,fill,stroke=dark,lw=2){
    ctx.beginPath();ctx.ellipse(x,y,rx,ry,0,0,Math.PI*2);
    ctx.fillStyle=fill;ctx.fill();if(stroke){ctx.lineWidth=lw;ctx.strokeStyle=stroke;ctx.stroke();}
  }
  function drawFrame(index,pose,step,blink){
    const ox=(index%cols)*fw,oy=Math.floor(index/cols)*fh;
    ctx.save();ctx.translate(ox,oy);
    const run=pose==='run',happy=pose==='happy',sleep=pose==='sleep',eat=pose==='eat',drink=pose==='drink',sad=pose==='sad',dance=pose==='dance';
    const walk=pose==='walk',wash=pose==='wash',play=pose==='play',fall=pose==='fall',rise=pose==='jump',land=pose==='land';
    const wave=Math.sin(step*Math.PI/2), gait=Math.sin(step*Math.PI/3),chew=Math.abs(wave);
    const tailSwing=run?gait*7:walk?gait*5:dance||play?wave*10:wash?wave*6:wave*2.5;
    const bob=run?gait*3:walk?Math.abs(gait)*2:land?4-step*2:play?(-chew*7):happy?chew*4:wave*(sleep?1:1.2);
    ctx.translate(0,bob);
    if(sleep){
      // Postura de sueño propia: Dino se tumba de lado y se hace una bolita.
      ctx.fillStyle='rgba(55,38,25,.18)';ctx.beginPath();ctx.ellipse(84,140,51,7,0,0,Math.PI*2);ctx.fill();
      // Cola rodeando la espalda y acercándose al vientre.
      ctx.lineCap='round';ctx.lineJoin='round';
      ctx.strokeStyle=dark;ctx.lineWidth=23;ctx.beginPath();ctx.moveTo(53,111);ctx.bezierCurveTo(25,123,20,99,34,83);ctx.bezierCurveTo(46,68,62,79,63,94);ctx.stroke();
      ctx.strokeStyle=base;ctx.lineWidth=16;ctx.beginPath();ctx.moveTo(53,109);ctx.bezierCurveTo(31,117,28,99,39,86);ctx.bezierCurveTo(48,77,57,84,59,96);ctx.stroke();
      // Cuerpo tumbado en horizontal.
      const restGrad=ctx.createRadialGradient(73,83,7,83,105,58);
      restGrad.addColorStop(0,light);restGrad.addColorStop(.58,base);restGrad.addColorStop(1,dark);
      blob(82,105,49*bodyScale,29*bodyScale,restGrad,dark,3);
      // Barriguita visible, recogida hacia las patas.
      const restBelly=ctx.createLinearGradient(76,99,103,133);
      restBelly.addColorStop(0,'#fff5d5');restBelly.addColorStop(.7,belly);restBelly.addColorStop(1,bellyShade);
      blob(91,119,30,15,restBelly,'#bd8b5c',1.5);
      // Placas dorsales siguiendo la curva del lomo.
      [[49,88,7],[64,78,8],[80,74,8],[96,77,7]].forEach(([x,y,z])=>{
        ctx.fillStyle=dark;ctx.beginPath();ctx.moveTo(x-z,y+8);ctx.quadraticCurveTo(x-z*.6,y-z,x,y-z*1.35);ctx.quadraticCurveTo(x+z,y-z*.55,x+z,y+8);ctx.closePath();ctx.fill();
        ctx.fillStyle=light;ctx.beginPath();ctx.ellipse(x-2,y-z*.35,2,z*.3,-.3,0,Math.PI*2);ctx.fill();
      });
      // Manchas de la piel en el costado.
      [[57,101,5],[74,91,6],[91,99,5],[109,111,4],[67,117,4]].forEach(([x,y,z])=>{
        ctx.fillStyle=spotColor;ctx.beginPath();ctx.arc(x,y,z,0,Math.PI*2);ctx.fill();
        ctx.fillStyle='rgba(255,222,169,.42)';ctx.beginPath();ctx.arc(x-1,y-1,z*.28,0,Math.PI*2);ctx.fill();
      });
      // Patas dobladas y metidas debajo del cuerpo.
      blob(62,126,17,10,dark,dark,1);blob(62,124,14,7,base,null);
      blob(91,130,17,9,dark,dark,1);blob(91,128,14,6,base,null);
      blob(54,130,12,5,light,dark,1);blob(84,134,12,5,light,dark,1);
      // Cuello recogido y cabeza descansando sobre el vientre.
      ctx.fillStyle=belly;ctx.beginPath();ctx.moveTo(96,103);ctx.quadraticCurveTo(100,88,111,86);ctx.quadraticCurveTo(123,91,125,108);ctx.lineTo(108,119);ctx.closePath();ctx.fill();
      ctx.strokeStyle='#bd8b5c';ctx.lineWidth=1.5;ctx.stroke();
      const restHead=ctx.createRadialGradient(105,71,3,116,91,36);
      restHead.addColorStop(0,light);restHead.addColorStop(.62,base);restHead.addColorStop(1,dark);
      blob(115,89,29*headScale,25*headScale,restHead,dark,3);
      const restMuzzle=ctx.createLinearGradient(119,91,148,111);
      restMuzzle.addColorStop(0,'#fff0c8');restMuzzle.addColorStop(1,'#e5b879');
      blob(137,105,17,10,restMuzzle,'#a96c43',1.5);
      // Brazos abrazando la barriga.
      ctx.lineCap='round';ctx.strokeStyle=dark;ctx.lineWidth=11;ctx.beginPath();ctx.moveTo(105,108);ctx.quadraticCurveTo(93,119,83,114);ctx.stroke();
      ctx.strokeStyle=base;ctx.lineWidth=7;ctx.beginPath();ctx.moveTo(105,108);ctx.quadraticCurveTo(94,116,84,112);ctx.stroke();
      // Ojos cerrados del todo y sonrisa tranquila.
      ctx.strokeStyle=dark;ctx.lineWidth=3;ctx.lineCap='round';
      ctx.beginPath();ctx.moveTo(105,86);ctx.quadraticCurveTo(112,92,119,86);ctx.stroke();
      ctx.beginPath();ctx.moveTo(122,88);ctx.quadraticCurveTo(128,93,134,88);ctx.stroke();
      ctx.strokeStyle='#75452e';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(131,112);ctx.quadraticCurveTo(138,115,144,110);ctx.stroke();
      ctx.fillStyle='#78452f';ctx.beginPath();ctx.ellipse(146,100,2,1.5,-.2,0,Math.PI*2);ctx.fill();
      ctx.fillStyle='rgba(255,153,139,.55)';ctx.beginPath();ctx.ellipse(121,101,6,3,0,0,Math.PI*2);ctx.fill();
      // Respiración muy suave y zzz.
      ctx.fillStyle='#547d69';ctx.font='bold 12px sans-serif';ctx.fillText('z',145,76);ctx.font='bold 9px sans-serif';ctx.fillText('z',153,66);
      ctx.restore();return;
    }
    // El resto de posturas conserva el dibujo habitual.
    if(sleep){ctx.translate(82,88);ctx.rotate(.34);ctx.scale(.91,.78);ctx.translate(-82,-82);}
    const stride=run?gait*10:walk?gait*6:rise?-7:fall?5:dance||play?wave*7:0;
    // sombra suave
    ctx.fillStyle='rgba(55,38,25,.16)';ctx.beginPath();ctx.ellipse(82,132,52,7,0,0,Math.PI*2);ctx.fill();
    // Cola recogida alrededor de la parte trasera al dormir.
    ctx.lineCap='round';ctx.lineJoin='round';
    if(sleep){
      ctx.strokeStyle=dark;ctx.lineWidth=24;ctx.beginPath();ctx.moveTo(91,96);ctx.bezierCurveTo(53,119,29,111,39,87);ctx.bezierCurveTo(45,72,61,77,69,91);ctx.stroke();
      ctx.strokeStyle=base;ctx.lineWidth=18;ctx.beginPath();ctx.moveTo(91,94);ctx.bezierCurveTo(56,112,37,106,46,88);ctx.bezierCurveTo(51,78,61,82,69,93);ctx.stroke();
    }else{
      ctx.strokeStyle=dark;ctx.lineWidth=25;ctx.beginPath();ctx.moveTo(91,94);ctx.bezierCurveTo(55,106,35,100,23,76);ctx.quadraticCurveTo(15,61,23+tailSwing,48);ctx.stroke();
      ctx.strokeStyle=base;ctx.lineWidth=19;ctx.beginPath();ctx.moveTo(91,92);ctx.bezierCurveTo(57,101,39,96,28,75);ctx.quadraticCurveTo(20,60,28+tailSwing,49);ctx.stroke();
    }
    // Patitas recogidas debajo del vientre, en vez de quedar estiradas.
    if(sleep){
      blob(61,111,17,10,dark,dark,1);blob(61,109,14,7,base,null);
      blob(91,115,17,10,dark,dark,1);blob(91,113,14,7,base,null);
      blob(54,118,17,6,light,dark,1);blob(84,122,17,6,light,dark,1);
    }else{
      for(const [x,dy] of [[62,stride],[106,-stride]]){
        blob(x,111+dy,13,22,dark,dark,1);blob(x+1,108+dy,10,19,base,null);
        blob(x+5,128+dy,16,7,light,dark,1.5);
        for(let n=0;n<3;n++){ctx.strokeStyle='#fff0d6';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(x-3+n*7,129+dy);ctx.lineTo(x-1+n*7,133+dy);ctx.stroke();}
      }
    }
    // cuerpo voluminoso y cuello
    const bodyGrad=ctx.createRadialGradient(73,65,8,83,91,58);
    bodyGrad.addColorStop(0,light);bodyGrad.addColorStop(.58,base);bodyGrad.addColorStop(1,dark);
    blob(83,88,49*bodyScale,34*bodyScale,bodyGrad,dark,3);
    // barriga crema prominente
    const bellyGrad=ctx.createLinearGradient(82,76,108,128);
    bellyGrad.addColorStop(0,'#fff5d5');bellyGrad.addColorStop(.65,belly);bellyGrad.addColorStop(1,bellyShade);
    blob(91,100,30,30,bellyGrad,'#bd8b5c',1.5);
    // cuello elevado
    ctx.fillStyle=belly;ctx.beginPath();ctx.moveTo(87,87);ctx.bezierCurveTo(72,73,71,49,82,35);ctx.lineTo(111,38);ctx.bezierCurveTo(103,59,111,78,116,88);ctx.closePath();ctx.fill();
    ctx.strokeStyle='#bd8b5c';ctx.lineWidth=1.5;ctx.stroke();
    // placas dorsales redondeadas
    const plates=sex==='macho'?[[51,62,9],[64,48,10],[79,39,10],[95,38,8]]:[[52,62,8],[66,49,9],[81,41,9],[96,41,7]];
    plates.forEach(([x,y,sz],n)=>{ctx.fillStyle=dark;ctx.beginPath();ctx.moveTo(x-sz,y+7);ctx.quadraticCurveTo(x-sz*.65,y-sz*1.35,x,y-sz*1.55);ctx.quadraticCurveTo(x+sz*1.2,y-sz*.6,x+sz,y+7);ctx.closePath();ctx.fill();ctx.strokeStyle=dark;ctx.lineWidth=1.5;ctx.stroke();ctx.fillStyle=light;ctx.beginPath();ctx.ellipse(x-2,y-sz*.45,2,sz*.42,-.3,0,Math.PI*2);ctx.fill();});
    // manchas circulares grandes del lomo y cola
    const spots=[[48,82,7],[64,69,6],[82,73,8],[103,83,7],[119,96,6],[40,71,4],[32,61,4],[71,105,5],[111,111,5]];
    spots.forEach(([x,y,rad],n)=>{ctx.fillStyle=spotColor;ctx.beginPath();ctx.arc(x,y,rad,0,Math.PI*2);ctx.fill();ctx.strokeStyle='rgba(83,45,29,.28)';ctx.lineWidth=1.3;ctx.stroke();ctx.fillStyle='rgba(255,222,169,.42)';ctx.beginPath();ctx.ellipse(x-rad*.28,y-rad*.35,rad*.34,rad*.2,-.4,0,Math.PI*2);ctx.fill();});
    // brazos cortos delanteros con pequeñas uñas
    for(const [x,y,flip] of [[72,92,1],[119,91,-1]]){
      const lift=wash?8+flip*wave*6:play?12+flip*wave*7:rise?5:0;
      ctx.strokeStyle=dark;ctx.lineWidth=13;ctx.lineCap='round';ctx.beginPath();ctx.moveTo(x,y);ctx.quadraticCurveTo(x+flip*10,y+8-lift*.45,x+flip*7,y+20-lift);ctx.stroke();
      ctx.strokeStyle=base;ctx.lineWidth=9;ctx.beginPath();ctx.moveTo(x,y);ctx.quadraticCurveTo(x+flip*9,y+8-lift*.45,x+flip*6,y+18-lift);ctx.stroke();
      for(let n=0;n<2;n++){ctx.strokeStyle='#fff0d6';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(x+flip*6+n*3,y+17-lift);ctx.lineTo(x+flip*8+n*3,y+21-lift);ctx.stroke();}
    }
    // La cabeza baja hacia el pecho al acurrucarse.
    ctx.save();ctx.translate(108,43);ctx.translate(0,drink?8+chew*6:eat?chew*3:sad?4:0);ctx.rotate(drink?.14+chew*.07:eat?wave*.035:sad?.07:dance||wash||play?wave*.065:rise?-.14:fall?.12:land?.08:0);ctx.translate(-108,-43);
    const headGrad=ctx.createRadialGradient(105,28,4,112,48,42);
    headGrad.addColorStop(0,light);headGrad.addColorStop(.62,base);headGrad.addColorStop(1,dark);
    blob(108,43,37*headScale,34*headScale,headGrad,dark,3);
    // hocico ancho y amable
    const muzzleGrad=ctx.createLinearGradient(103,47,146,78);
    muzzleGrad.addColorStop(0,'#fff0c8');muzzleGrad.addColorStop(1,'#e5b879');
    blob(132,67,27,17,muzzleGrad,'#a96c43',2);
    // mandíbula inferior y boca sonriente
    if(sleep||sad||(eat&&step%2===0)||(drink&&step%2===0)){
      ctx.strokeStyle='#75452e';ctx.lineWidth=2.4;ctx.beginPath();ctx.moveTo(119,78);ctx.quadraticCurveTo(130,sad?73:82,140,sad?81:76);ctx.stroke();
    }else{
      ctx.fillStyle='#653b32';ctx.beginPath();ctx.moveTo(109,68);ctx.quadraticCurveTo(128,87,148,69);ctx.quadraticCurveTo(143,91,121,88);ctx.quadraticCurveTo(108,83,109,68);ctx.fill();
      ctx.fillStyle='#e98786';ctx.beginPath();ctx.ellipse(130,82,10,4,0,0,Math.PI);ctx.fill();
    }
    // ojos grandes con iris azul verdoso y reflejos
    for(const [x,y,scale] of [[93,34,1],[121,39,.94]]){
      blob(x,y,11*scale,14*scale,'#fffdf2','#75452e',1.7);
      const iris=ctx.createRadialGradient(x-2,y-2,1,x,y,8*scale);
      iris.addColorStop(0,'#9be1d8');iris.addColorStop(.55,'#267d83');iris.addColorStop(1,'#16434b');
      blob(x+1,y+1,7*scale,9*scale,iris,'#17464b',.8);
      blob(x+2,y+2,3.8*scale,6*scale,'#102d30',null);
      blob(x-2,y-4,2.8*scale,3.2*scale,'#fff',null);
      blob(x+5,y+5,1.3,1.5,'rgba(255,255,255,.8)',null);
      if(blink||sleep||(drink&&step===2)||(happy&&step===2)){
        // Párpado completo: tapa iris, pupila y blanco, sin dejar el ojo entreabierto.
        ctx.fillStyle=base;ctx.beginPath();ctx.ellipse(x,y,12.5*scale,15.5*scale,0,0,Math.PI*2);ctx.fill();
        ctx.strokeStyle=dark;ctx.lineWidth=2.8;ctx.beginPath();
        ctx.moveTo(x-11*scale,y+1*scale);ctx.quadraticCurveTo(x,y+8*scale,x+11*scale,y+1*scale);ctx.stroke();
        ctx.strokeStyle=light;ctx.lineWidth=1.2;ctx.beginPath();ctx.moveTo(x-7*scale,y-3*scale);ctx.quadraticCurveTo(x,y+1*scale,x+7*scale,y-3*scale);ctx.stroke();
      }
    }
    // cejas expresivas y fosas nasales
    ctx.strokeStyle=sex==='hembra'?'#8b4b36':'#6d3828';ctx.lineWidth=4;ctx.lineCap='round';
    ctx.beginPath();ctx.moveTo(83,17);ctx.quadraticCurveTo(95,8,105,17);ctx.stroke();
    ctx.beginPath();ctx.moveTo(111,20);ctx.quadraticCurveTo(123,12,132,24);ctx.stroke();
    ctx.fillStyle='#78452f';ctx.beginPath();ctx.ellipse(145,60,2.5,1.8,-.2,0,Math.PI*2);ctx.fill();
    ctx.fillStyle='rgba(255,153,139,.55)';ctx.beginPath();ctx.ellipse(91,57,7,4,0,0,Math.PI*2);ctx.fill();
    // La cresta acompaña el movimiento de la cabeza.
    // sexo: macho con cresta más puntiaguda; hembra con copete redondeado y pequeñas marcas claras
    if(sex==='macho'){
      ctx.fillStyle=dark;ctx.beginPath();ctx.moveTo(79,20);ctx.lineTo(85,3);ctx.lineTo(94,18);ctx.lineTo(104,0);ctx.lineTo(112,19);ctx.closePath();ctx.fill();
      ctx.fillStyle=light;ctx.beginPath();ctx.moveTo(85,17);ctx.lineTo(87,8);ctx.lineTo(94,18);ctx.lineTo(104,6);ctx.lineTo(108,19);ctx.closePath();ctx.fill();
    }else{
      blob(96,10,15,7,light,dark,1.5);
      ctx.fillStyle='rgba(255,245,219,.8)';for(let n=0;n<3;n++){ctx.beginPath();ctx.arc(57+n*11,83+(n%2)*5,3,0,Math.PI*2);ctx.fill();}
    }
    ctx.restore();
    // brillo de piel y pequeñas escamas
    ctx.save();ctx.globalAlpha=.23;ctx.strokeStyle='#fff7dc';ctx.lineWidth=1.5;
    for(let n=0;n<9;n++){const x=52+(n%3)*13,y=76+Math.floor(n/3)*10;ctx.beginPath();ctx.arc(x,y,3,.2,Math.PI-.2);ctx.stroke();}
    ctx.restore();
    // etapa anciana: arrugas suaves
    if(ageStage==='Anciano'){ctx.strokeStyle='rgba(111,73,47,.45)';ctx.lineWidth=1.3;for(let n=0;n<3;n++){ctx.beginPath();ctx.moveTo(85,51+n*4);ctx.lineTo(95,53+n*4);ctx.stroke();}}
    if(pose==='sleep'){ctx.fillStyle='#fff';ctx.font='bold 15px sans-serif';ctx.fillText('z',145,16);}
    ctx.restore();
  }
  for(let i=0;i<4;i++)drawFrame(i,'idle',i,false);
  for(let i=0;i<6;i++)drawFrame(6+i,'run',i,false);
  drawFrame(12,'jump',0,false);drawFrame(13,'fall',0,false);
  for(let i=0;i<6;i++)drawFrame(48+i,'walk',i,false);
  for(let i=0;i<4;i++){drawFrame(14+i,'wash',i,false);drawFrame(54+i,'play',i,false);}
  drawFrame(22,'land',0,false);drawFrame(23,'land',2,false);
  for(let i=0;i<4;i++)drawFrame(18+i,'idle',i,i===1||i===2);
  for(let i=0;i<4;i++){drawFrame(24+i,'happy',i,false);drawFrame(28+i,'sad',i,false);drawFrame(32+i,'sleep',i,true);drawFrame(36+i,'eat',i,false);drawFrame(40+i,'drink',i,false);drawFrame(44+i,'dance',i,false);}
  for(let i=0;i<cols*rows;i++)sheet.add(i,0,(i%cols)*fw,Math.floor(i/cols)*fh,fw,fh);
  sheet.refresh();
  ['dino-idle','dino-run','dino-jump','dino-blink','dino-happy','dino-sad','dino-sleep','dino-eat','dino-drink','dino-dance','dino-walk','dino-fall','dino-land','dino-wash','dino-play'].forEach(key=>{if(scene.anims.exists(key))scene.anims.remove(key);});
  scene.anims.create({key:'dino-idle',frames:scene.anims.generateFrameNumbers('dino',{start:0,end:3}),frameRate:4,repeat:-1});
  scene.anims.create({key:'dino-run',frames:scene.anims.generateFrameNumbers('dino',{start:6,end:11}),frameRate:12,repeat:-1});
  for(const [key,start,end,frameRate,repeat] of [
    ['jump',12,12,10,0],['fall',13,13,10,0],['land',22,23,12,0],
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
function makeGemTexture(scene){const g=scene.make.graphics({x:0,y:0,add:false});g.fillStyle(0x24b7a4,1);g.lineStyle(3,0xe1fff7,1);g.beginPath();g.moveTo(16,1);g.lineTo(30,12);g.lineTo(23,32);g.lineTo(9,32);g.lineTo(2,12);g.closePath();g.fillPath();g.strokePath();g.fillStyle(0xffffff,.75);g.fillTriangle(16,4,10,13,16,27);g.generateTexture('gem',34,36);g.destroy();}
function makeAppleTexture(scene){
 const g=scene.make.graphics({x:0,y:0,add:false});g.fillStyle(0x39834b,1);g.fillRect(15,1,4,10);
 g.fillStyle(0xed4b3e,1);g.fillCircle(12,15,10);g.fillCircle(22,15,10);
 g.fillStyle(0xffe6d5,1);g.fillCircle(9,11,2);g.generateTexture('apple',34,30);g.destroy();
}
function makeGround(scene){
 const g=scene.make.graphics({x:0,y:0,add:false});g.fillStyle(0x75b86d,1);g.fillRect(0,0,WORLD_W,80);
 g.fillStyle(0xd1b77c,1);g.fillRect(0,18,WORLD_W,9);g.generateTexture('ground',WORLD_W,80);g.destroy();
}
function makeWorldTextures(scene){
 const palettes=[['#286343','#3b8950','#70b65c'],['#315f47','#4c8a55','#91bd67'],['#255a42','#347a4b','#5fa65c']];
 palettes.forEach((p,i)=>{const tex=scene.textures.createCanvas('tree-'+i,160,220),ctx=tex.getContext();const trunk=ctx.createLinearGradient(64,90,100,215);trunk.addColorStop(0,'#a8794b');trunk.addColorStop(.5,'#795037');trunk.addColorStop(1,'#4e382b');ctx.fillStyle=trunk;ctx.beginPath();ctx.moveTo(69,215);ctx.quadraticCurveTo(73,165,68,124);ctx.lineTo(91,124);ctx.quadraticCurveTo(89,175,101,215);ctx.closePath();ctx.fill();ctx.strokeStyle='#c3935b';ctx.lineWidth=4;ctx.beginPath();ctx.moveTo(77,205);ctx.quadraticCurveTo(82,158,78,132);ctx.stroke();ctx.strokeStyle='#68432e';ctx.lineWidth=9;ctx.beginPath();ctx.moveTo(76,150);ctx.quadraticCurveTo(48,117,33,96);ctx.moveTo(87,144);ctx.quadraticCurveTo(112,114,127,91);ctx.stroke();
 const clusters=[[80,73,55,61],[42,91,39,45],[117,91,39,45],[58,48,38,43],[102,46,40,44],[80,105,47,44]];clusters.forEach(([x,y,rx,ry],k)=>{const g=ctx.createRadialGradient(x-rx*.25,y-ry*.35,2,x,y,Math.max(rx,ry));g.addColorStop(0,p[2]);g.addColorStop(.55,p[1]);g.addColorStop(1,p[0]);ctx.fillStyle=g;ctx.beginPath();ctx.ellipse(x,y,rx,ry,(k%3-.8)*.12,0,Math.PI*2);ctx.fill();});
 ctx.fillStyle='rgba(190,230,130,.65)';for(let n=0;n<28;n++){const x=28+(n*37)%105,y=35+(n*23)%100;ctx.beginPath();ctx.ellipse(x,y,3.2,5.2,(n%3)*.5,0,Math.PI*2);ctx.fill();}ctx.fillStyle='rgba(255,235,160,.8)';for(let n=0;n<5;n++){ctx.beginPath();ctx.arc(44+n*18,78+(n%2)*18,2,0,Math.PI*2);ctx.fill();}tex.refresh();});
 const bush=scene.textures.createCanvas('bush-texture',112,72),bc=bush.getContext(),bg=bc.createRadialGradient(48,15,2,55,37,48);bg.addColorStop(0,'#8dc86b');bg.addColorStop(.55,'#438a4f');bg.addColorStop(1,'#245d3c');bc.fillStyle=bg;[[30,42,26,24],[55,32,34,30],[82,43,25,22]].forEach(a=>{bc.beginPath();bc.ellipse(...a,0,0,Math.PI*2);bc.fill();});bc.fillStyle='rgba(220,244,154,.7)';for(let i=0;i<18;i++){bc.beginPath();bc.ellipse(15+(i*19)%82,15+(i*11)%40,2.4,4,0,0,Math.PI*2);bc.fill();}bush.refresh();
 const terrain=scene.textures.createCanvas('terrain-texture',512,100),tc=terrain.getContext(),soil=tc.createLinearGradient(0,0,0,100);soil.addColorStop(0,'#8fbd65');soil.addColorStop(.07,'#527d42');soil.addColorStop(.13,'#76563c');soil.addColorStop(1,'#503a2e');tc.fillStyle=soil;tc.fillRect(0,0,512,100);tc.fillStyle='#78ad53';tc.fillRect(0,0,512,5);tc.fillStyle='#b2cf70';tc.fillRect(0,5,512,2);for(let i=0;i<115;i++){const x=(i*67)%512,y=22+(i*29)%74;tc.fillStyle=i%3?'rgba(42,31,25,.22)':'rgba(190,145,94,.32)';tc.beginPath();tc.ellipse(x,y,2+(i%4),1.2+(i%2),0,0,Math.PI*2);tc.fill();}tc.strokeStyle='rgba(47,93,43,.75)';tc.lineWidth=1.3;for(let i=0;i<80;i++){const x=(i*31)%512;tc.beginPath();tc.moveTo(x,7);tc.lineTo(x-2,2+(i%4));tc.lineTo(x+2,6);tc.stroke();}terrain.refresh();
 const river=scene.textures.createCanvas('river-texture',512,145),rc=river.getContext(),water=rc.createLinearGradient(0,0,0,145);water.addColorStop(0,'#8de1e7');water.addColorStop(.18,'#3db6c6');water.addColorStop(.62,'#248ca9');water.addColorStop(1,'#17617d');rc.fillStyle=water;rc.fillRect(0,0,512,145);for(let i=0;i<38;i++){const x=(i*83)%512,y=8+(i*37)%132;rc.strokeStyle=i%3?'rgba(207,250,247,.22)':'rgba(255,255,255,.36)';rc.lineWidth=1+(i%2);rc.beginPath();rc.ellipse(x,y,12+(i%5)*5,2+(i%2),0,0,Math.PI*2);rc.stroke();}for(let i=0;i<18;i++){const x=(i*61)%512,y=20+(i*43)%110;rc.fillStyle='rgba(20,77,105,.18)';rc.beginPath();rc.ellipse(x,y,7,3,0,0,Math.PI*2);rc.fill();}river.refresh();
 const surface=scene.textures.createCanvas('river-surface',512,18),sc=surface.getContext(),sg=sc.createLinearGradient(0,0,0,18);sg.addColorStop(0,'#c7ffff');sg.addColorStop(.5,'#72dce3');sg.addColorStop(1,'#2699b4');sc.fillStyle=sg;sc.fillRect(0,0,512,18);sc.strokeStyle='rgba(255,255,255,.7)';sc.lineWidth=2;sc.beginPath();for(let x=0;x<=512;x+=8){const y=7+Math.sin(x*.035)*2; if(x===0)sc.moveTo(x,y);else sc.lineTo(x,y);}sc.stroke();surface.refresh();
}
function makeTree(scene,x,y,s=1){const d=1.1+y/10000;scene.add.ellipse(x,y+1,60*s,12*s,0x294a34,.2).setDepth(d-.01);const variant=Math.abs(Math.floor(x/113))%3;scene.add.image(x,y,'tree-'+variant).setOrigin(.5,1).setScale(s).setDepth(d+.02);}
function makeBush(scene,x,y,s=1){const d=1.2+y/10000;scene.add.ellipse(x,y+4,58*s,12*s,0x294a34,.18).setDepth(d);scene.add.image(x,y,'bush-texture').setOrigin(.5,1).setScale(s).setDepth(d+.02);}
function refreshDinoAppearance(){
 if(!sceneRef||!player?.active)return;
 const anim=player.anims.currentAnim?.key||'dino-idle';
 sceneRef.textures.remove('dino');
 makeDinoTexture(sceneRef);
 player.setTexture('dino',0);
 player.anims.play(anim,true);
}
function updateHud(){
 updateHomeCareUI();
 $('#appleCount').textContent=score;const gc=$('#gemCount');if(gc)gc.textContent=gems;updateDaily();
 const age=ageInfo();const ageNode=$('#petAge');if(ageNode)ageNode.textContent=age.stage+' · '+age.days+' días'+(age.nextStageDays!==null?' · siguiente etapa en '+age.nextStageDays+' d':'');if(player&&lastAgeStage&&age.stage!==lastAgeStage){refreshDinoAppearance();sceneRef?.tweens?.add({targets:player,scale:1.05*age.scale,duration:1100,ease:'Back.Out'});toast('🎉 ¡'+petName+' ha cambiado de etapa! Ahora es '+age.stage.toLowerCase()+'.');}lastAgeStage=age.stage;
 for(const [k,v] of Object.entries(meters)){const el=$('#'+k);if(el)el.value=Math.round(v);}const inv=$('#inventory');if(inv)inv.textContent=inventory;
 $('#quest').textContent=meters.hunger<35?'🍎 ¡Consigue manzanas!':meters.thirst<35?'💧 ¡Busca el riachuelo!':meters.clean<35?'🫧 ¡Date un baño!':homeInside&&poopCount?'💩 ¡Limpia la caja de arena!':'✨ Explora el valle y descubre sus secretos';
 const rank=$('#rank');if(rank)rank.textContent='Nivel '+(1+Math.floor(score/8))+' · '+(score>=16?'Gran explorador':'Explorador');
}
function toast(message){const b=$('#bubble');if(!b)return;clearTimeout(toast.timer);b.classList.remove('toast-in');b.style.display='none';b.textContent=String(message||'').slice(0,150);requestAnimationFrame(()=>{b.style.display='block';b.classList.add('toast-in');});toast.timer=setTimeout(()=>{b.classList.remove('toast-in');b.style.display='none';b.textContent='';},2200);}
function setMood(label,emoji,reason){if(currentMood===label)return;currentMood=label;const node=$('#petMood');if(node)node.textContent=emoji+' '+label;if(moodIcon){moodIcon.setText(emoji);sceneRef?.tweens?.add({targets:moodIcon,scale:1.35,duration:150,yoyo:true});}if(player?.active){if(label==='Dormido')player.setTint(0xb7c9bd);else if(label==='Triste'||label==='Agotado'||label==='Sediento'||label==='Hambriento')player.setTint(0xc5c9d8);else if(label==='Feliz')player.setTint(0xfff0b3);else player.clearTint();}if(reason)toast(emoji+' '+petName+' '+reason);}
function refreshMood(){let label='Contento',emoji='😊';if(isSleeping){label='Dormido';emoji='💤';}else if(meters.thirst<22){label='Sediento';emoji='🥵';}else if(meters.hunger<22){label='Hambriento';emoji='🥺';}else if(meters.energy<18){label='Agotado';emoji='😴';}else if(meters.clean<20||(homeInside&&poopCount>=3)){label='Incómodo';emoji='😖';}else if(meters.happiness<22){label='Triste';emoji='😢';}else if(meters.happiness>82&&meters.energy>35){label='Feliz';emoji='🤩';}setMood(label,emoji,'');}
const dinoCareAnimations={eat:'dino-eat',drink:'dino-drink',wash:'dino-wash',play:'dino-play'};
function dinoMotionPose({sleep,bed,grounded,vy,vx,landing,action,mood}){
 if(sleep)return 'dino-sleep';
 if(bed)return 'dino-walk';
 if(!grounded)return vy<0?'dino-jump':'dino-fall';
 if(landing)return 'dino-land';
 if(action)return action;
 if(Math.abs(vx)>13)return Math.abs(vx)<145?'dino-walk':'dino-run';
 if(mood==='Feliz')return 'dino-happy';
 if(['Triste','Agotado','Sediento','Hambriento','Incómodo'].includes(mood))return 'dino-sad';
 return 'dino-idle';
}
function animateAction(kind){
 const anim=dinoCareAnimations[kind];if(!player||!sceneRef||!anim)return;
 specialAnim=anim;specialAnimUntil=Date.now()+(kind==='play'?1500:1150);
 autoWalkDirection=0;autoWalkUntil=0;player.setAccelerationX(0);player.setVelocityX(0);
 player.anims.play(anim,true);
 if(kind==='play'&&!homeInside)player.setVelocityY(-300);
 if(kind==='wash'){
  for(let i=0;i<5;i++){
   const bubble=sceneRef.add.circle(player.x+(i-2)*12,player.y+22,3+i%3,0xb6edff,.85).setStrokeStyle(1,0xffffff,.85).setDepth(8);
   sceneRef.tweens.add({targets:bubble,y:bubble.y-45-i*3,x:bubble.x+(i-2)*5,alpha:0,duration:450+i*90,onComplete:()=>bubble.destroy()});
  }
 }
}
function queueDinoJump(){
 if(!sceneRef||!player||homeInside||isSleeping||hiddenAt)return;
 sceneRef.jumpBufferedUntil=sceneRef.time.now+135;
}
function makeDinoDust(scene,count,floor){
 for(let i=0;i<count;i++){
  const side=count===1?(player.flipX?1:-1):(i%2?1:-1);
  const dust=scene.add.circle(player.x+side*(12+i*4),floor-3,3+i%2,0xd4bf99,.58).setDepth(4);
  scene.tweens.add({targets:dust,x:dust.x+side*(14+i*4),y:dust.y-12-i*2,alpha:0,scale:1.85,duration:330+i*35,onComplete:()=>dust.destroy()});
 }
}
function liveFeed(message){const el=$('#liveFeed');if(!el)return;clearTimeout(liveFeed.timer);el.textContent=String(message||'').slice(0,120);el.classList.remove('feed-in');el.hidden=false;el.style.opacity='1';liveFeed.timer=setTimeout(()=>{el.style.opacity='0';setTimeout(()=>{if(el.style.opacity==='0')el.textContent='';},250);},6500);}
function showPetThought(icon){if(!sceneRef||!player?.active)return;const thought=sceneRef.add.text(player.x,player.y-112,icon,{fontFamily:'system-ui,sans-serif',fontSize:'23px'}).setOrigin(.5).setDepth(16);sceneRef.tweens.add({targets:thought,y:thought.y-25,alpha:0,duration:1150,ease:'Sine.easeOut',onComplete:()=>thought.destroy()});}
function apiHeaders(){const init=window.Telegram?.WebApp?.initData;return {'content-type':'application/json','x-telegram-init-data':init||''};}
function addPetChatMessage(role,content){const log=$('#petChatLog');if(!log)return;const row=document.createElement('div');row.className='pet-chat-message '+(role==='user'?'human':'pet');const who=document.createElement('b'),body=document.createElement('span');who.textContent=role==='user'?'Tú':'🦖 '+petName;body.textContent=String(content||'').slice(0,700);row.append(who,body);log.append(row);log.scrollTop=log.scrollHeight;}
async function loadPetChat(){const log=$('#petChatLog');if(!log||log.dataset.loaded==='1')return;log.innerHTML='<div class="pet-chat-empty">💚 Recuperando vuestra conversación…</div>';try{const r=await fetch('/api/chat/history',{headers:apiHeaders()});if(!r.ok)throw Error('No se pudo recuperar el historial.');const d=await r.json();log.innerHTML='';(d.messages||[]).forEach(m=>addPetChatMessage(m.role,m.content));if(!log.children.length){const empty=document.createElement('div');empty.className='pet-chat-empty';empty.textContent='💚 Aquí empieza vuestra conversación.';log.append(empty);}log.dataset.loaded='1';}catch(e){log.innerHTML='<div class="pet-chat-empty">No se pudo cargar el chat. Ábrelo desde Telegram y vuelve a intentarlo.</div>';}}
async function sendPetChat(){const input=$('#petChatText'),send=$('#petChatSend'),message=input?.value.trim();if(!message||send?.disabled)return;if(!window.Telegram?.WebApp?.initData){toast('Abre Dinomundo desde Telegram para hablar con tu mascota.');return;}input.value='';send.disabled=true;addPetChatMessage('user',message);const log=$('#petChatLog'),typing=document.createElement('div');typing.className='pet-chat-typing';typing.textContent='🦖 '+petName+' está pensando…';log.append(typing);log.scrollTop=log.scrollHeight;try{const r=await fetch('/api/chat',{method:'POST',headers:apiHeaders(),body:JSON.stringify({message})});const d=await r.json();if(!r.ok)throw Error(d.error||'No se pudo enviar el mensaje.');typing.remove();addPetChatMessage('assistant',d.reply||'¡Estoy aquí contigo! 💚');meters.happiness=Math.min(100,meters.happiness+2);refreshMood();saveProgress();}catch(e){typing.remove();addPetChatMessage('assistant','Uy, he perdido un momento la conexión. ¿Me lo repites? 💚');}finally{send.disabled=false;input.focus();}}
function openSocialHub(tab='pet'){const hub=$('#socialHub');if(!hub)return;closePlazaChat();hub.hidden=false;switchSocialTab(tab);syncTelegramBackButton();if(tab==='pet'){ $('#petChatName').textContent=petName;loadPetChat();$('#petChatText').focus();}if(tab==='players')loadFriends();}
function switchSocialTab(tab){document.querySelectorAll('[data-social-tab]').forEach(b=>b.classList.toggle('active',b.dataset.socialTab===tab));$('#petSocialPanel').hidden=tab!=='pet';$('#playersSocialPanel').hidden=tab!=='players';$('#inviteSocialPanel').hidden=tab!=='invite';$('#privacySocialPanel').hidden=tab!=='privacy';$('#landSocialPanel').hidden=tab!=='land';if(tab==='privacy')loadSocialSettings();if(tab==='land')loadLandDesign();}

let walletBalance={apples:0,diamonds:0,stars:0},seenCareRequests=new Set(),careRequestsInitialized=false;
async function loadWallet(){
 const el=$('#walletSummary');if(!el)return;
 try{
  await fetch('/api/wallet/claim-legacy',{method:'POST',headers:apiHeaders(),body:JSON.stringify({apples:inventory,diamonds:gems})});
  const r=await fetch('/api/wallet',{headers:apiHeaders()});const d=await r.json();if(!r.ok)throw Error(d.error||'Inventario no disponible');
  walletBalance=d.wallet||walletBalance;
  el.textContent='🎒 🍎 '+walletBalance.apples+'  💎 '+walletBalance.diamonds+'  ⭐ '+walletBalance.stars;
 }catch(e){el.textContent='🎒 Inventario online no disponible';}
}
async function earnWallet(item,key){
 try{await fetch('/api/wallet/claim-legacy',{method:'POST',headers:apiHeaders(),body:JSON.stringify({apples:Math.max(0,inventory-(item==='apples'?1:0)),diamonds:Math.max(0,gems-(item==='diamonds'?1:0))})});const r=await fetch('/api/wallet/earn',{method:'POST',headers:apiHeaders(),body:JSON.stringify({item,key})});if(r.ok){const d=await r.json();if(d.wallet)walletBalance=d.wallet;if(item==='apples')inventory=Math.max(0,inventory-1);if(item==='diamonds')gems=Math.max(0,gems-1);saveProgress();updateHud();const el=$('#walletSummary');if(el)el.textContent='🎒 🍎 '+walletBalance.apples+'  💎 '+walletBalance.diamonds+'  ⭐ '+walletBalance.stars;}}
 catch(_){}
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
async function loadFriends(){const box=$('#friendsList');if(!box||box.dataset.loaded==='1')return;box.innerHTML='<div class="pet-chat-empty">Buscando dinosaurios…</div>';try{const r=await fetch('/api/friends',{headers:apiHeaders()});if(!r.ok)throw Error('No se pudo cargar la comunidad.');const d=await r.json();box.innerHTML='';(d.friends||[]).forEach(f=>{const card=document.createElement('div');card.className='friend-card';const info=document.createElement('div'),name=document.createElement('b'),meta=document.createElement('small');name.textContent='🦕 '+String(f.name||'Dinosaurio').slice(0,18);meta.textContent=(f.stage||'Mascota')+' · Comunidad';info.append(name,meta);const actions=document.createElement('div');actions.className='friend-actions';[['👋','hello'],['💚','hug'],['🎾','play']].forEach(([label,action])=>{const btn=document.createElement('button');btn.className='friend-visit';btn.textContent=label;btn.title=action==='hello'?'Saludar':action==='hug'?'Dar un abrazo':'Jugar';btn.addEventListener('click',()=>visitFriend(f,btn,action));actions.append(btn);});const plotBtn=document.createElement('button');plotBtn.className='friend-visit';plotBtn.textContent='🏡';plotBtn.title='Visitar parcela privada en directo';plotBtn.addEventListener('click',async()=>{plotBtn.disabled=true;try{const r=await fetch('/api/plot/visit?target='+encodeURIComponent(f.id),{headers:apiHeaders()});const d=await r.json();if(!r.ok)throw Error(d.error||'No se pudo visitar este terreno.');let preview=card.querySelector('.friend-plot-preview');if(!preview){preview=document.createElement('div');preview.className='friend-plot-preview';preview.style.cssText='grid-column:1/-1;padding:9px 11px;border-radius:12px;background:#eaf3e7;color:#28513b;font-size:13px;font-weight:800;margin-top:8px';card.append(preview);}preview.textContent='🏡 '+d.owner.name+' · '+d.plot.home+' '+d.plot.decor+' '+d.plot.water+' · Sala privada en directo…';await connectLive('plot:'+f.id);toast('🏡 Has entrado en la sala privada de '+d.owner.name+'.');}catch(e){toast(e.message);}finally{plotBtn.disabled=false;}});actions.append(plotBtn);const gifts=document.createElement('div');gifts.className='gift-row';[['🍎','apples'],['💎','diamonds'],['⭐','stars']].forEach(([label,item])=>{const gift=document.createElement('button');gift.textContent=label+' Regalar';gift.title='Enviar '+item+' a '+String(f.name||'esta mascota');gift.addEventListener('click',()=>sendGift(f,item,gift));gifts.append(gift);});card.append(info,actions);card.append(gifts);box.append(card);});if(!box.children.length){const empty=document.createElement('div');empty.className='pet-chat-empty';empty.textContent='Aún no hay más dinosaurios registrados. ¡Invita a tus amigos!';box.append(empty);}box.dataset.loaded='1';loadWallet();loadCareRequests();}catch(e){box.innerHTML='<div class="pet-chat-empty">No se pudo cargar la comunidad. Inténtalo más tarde.</div>';}}
async function visitFriend(friend,button,action='hello'){if(button.disabled)return;button.disabled=true;try{const r=await fetch('/api/visit',{method:'POST',headers:apiHeaders(),body:JSON.stringify({target:friend.id,action})});const d=await r.json();if(!r.ok)throw Error(d.error||'No se pudo visitar a esta mascota.');toast('💚 '+(d.message||'¡Saludo enviado!'));button.textContent='✓ Saludo enviado';}catch(e){toast(e.message);button.disabled=false;}}
let socialSettings={allow_visits:true,allow_invites:true,allow_match:true};
async function loadSocialSettings(){const feedback=$('#privacyFeedback');if(!feedback)return;feedback.textContent='Cargando ajustes…';try{const r=await fetch('/api/social/settings',{headers:apiHeaders()});if(!r.ok)throw Error('No se pudieron cargar los ajustes.');socialSettings=await r.json();$('#allowVisits').checked=socialSettings.allow_visits!==false;feedback.textContent='Tus preferencias están guardadas.';}catch(e){feedback.textContent='No se pudo conectar con los ajustes del servidor.';}}
async function saveSocialSettings(){const feedback=$('#privacyFeedback'),next={allow_visits:$('#allowVisits').checked};['allowVisits'].forEach(id=>$('#'+id).disabled=true);feedback.textContent='Guardando…';try{const r=await fetch('/api/social/settings',{method:'POST',headers:apiHeaders(),body:JSON.stringify({allow_visits:next.allow_visits})});const d=await r.json();if(!r.ok)throw Error(d.error||'No se pudieron guardar los ajustes.');socialSettings=next;feedback.textContent='✓ Preferencias guardadas en tu cuenta.';}catch(e){feedback.textContent=e.message;loadSocialSettings();}finally{['allowVisits'].forEach(id=>$('#'+id).disabled=false);}}
function shareDinomundo(){const url=location.origin+'/game';const text='¡Ven a jugar conmigo a Dinomundo! Crea tu dinosaurio y nos encontramos en el mundo 🦕';const share='https://t.me/share/url?url='+encodeURIComponent(url)+'&text='+encodeURIComponent(text);const tg=window.Telegram?.WebApp;if(tg?.openTelegramLink)tg.openTelegramLink(share);else if(navigator.share)navigator.share({title:'Dinomundo',text,url}).catch(()=>{});else window.open(share,'_blank','noopener');}

const LAND_KEY='dinomundo-land-v1:'+String(window.Telegram?.WebApp?.initDataUnsafe?.user?.id||'local');
let landDesign={home:'🏡',decor:'🌳',water:'💧'};
async function loadLandDesign(){
 try{const d=JSON.parse(localStorage.getItem(LAND_KEY)||'null');if(d)landDesign={...landDesign,...d};}catch(_){}
 renderLandDesign();
 const status=$('#landStatus');
 try{const r=await fetch('/api/plot',{headers:apiHeaders()});if(r.ok){const d=await r.json();if(d.plot&&typeof d.plot==='object'){landDesign={...landDesign,...d.plot};try{localStorage.setItem(LAND_KEY,JSON.stringify(landDesign));}catch(_){}renderLandDesign();if(status)status.textContent='✓ Tu parcela privada está guardada en el servidor.';return;}}}catch(e){console.warn('No se pudo recuperar la parcela del servidor',e);}
 if(telegramCloud()?.getItem){try{cloudGet('dinomundo-land-v1',(err,value)=>{if(err||!value){if(status)status.textContent='Parcela local; servidor no disponible.';return;}try{const remote=JSON.parse(value);if(remote&&typeof remote==='object'){landDesign={...landDesign,...remote};try{localStorage.setItem(LAND_KEY,JSON.stringify(landDesign));}catch(_){}renderLandDesign();if(status)status.textContent='Diseño recuperado de Telegram (copia de seguridad).';}}catch(e){console.warn('Diseño de terreno no válido',e);}});}catch(e){console.warn('No se pudo leer el terreno de Telegram',e);}}
}
function renderLandDesign(){
 const set=(id,value)=>{const el=$(id);if(el)el.textContent=value;};
 set('#landHome',landDesign.home);set('#landTree',landDesign.decor);set('#landWater',landDesign.water);set('#landName',(petName||'Mi mascota')+' · mi rincón');
 document.querySelectorAll('[data-land-home]').forEach(b=>b.classList.toggle('selected',b.dataset.landHome===landDesign.home));
 document.querySelectorAll('[data-land-decor]').forEach(b=>b.classList.toggle('selected',b.dataset.landDecor===landDesign.decor));
 document.querySelectorAll('[data-land-water]').forEach(b=>b.classList.toggle('selected',b.dataset.landWater===landDesign.water));
}
function chooseLandPart(kind,value){
 landDesign[kind]=value;let localSaved=false;try{localStorage.setItem(LAND_KEY,JSON.stringify(landDesign));localSaved=true;}catch(_){}renderLandDesign();
 const status=$('#landStatus');if(status)status.textContent='Guardando tu parcela privada…';
 fetch('/api/plot',{method:'POST',headers:apiHeaders(),body:JSON.stringify(landDesign)}).then(async r=>{const d=await r.json();if(!r.ok)throw Error(d.error||'No se pudo guardar en el servidor.');if(status)status.textContent='✓ Parcela privada guardada en tu cuenta.';if(telegramCloud()?.setItem)cloudSet('dinomundo-land-v1',JSON.stringify(landDesign));}).catch(e=>{console.warn('No se pudo guardar la parcela online',e);if(telegramCloud()?.setItem)cloudSet('dinomundo-land-v1',JSON.stringify(landDesign));if(status)status.textContent=localSaved?'Guardado en este móvil; servidor no disponible.':'No se pudo guardar el diseño.';});
}

function addChatMessage(from,message){const log=$('#chatLog');if(!log)return;const line=document.createElement('div'),name=document.createElement('b'),body=document.createElement('span');line.className='chat-line';name.textContent=String(from||'Jugador').slice(0,16)+': ';body.textContent=String(message||'').slice(0,180);line.append(name,body);log.append(line);log.classList.add('visible');while(log.children.length>3)log.firstElementChild.remove();setTimeout(()=>{line.classList.add('chat-line-out');setTimeout(()=>{line.remove();if(!log.children.length)log.classList.remove('visible');},260);},7000);}
function onlineCount(){const el=$('#onlineCount'),pill=$('.online-pill');if(el)el.textContent=(Object.keys(livePeers).length+1)+' online';if(pill)pill.classList.toggle('connected',liveSocket?.readyState===1);}
function addRemotePeer(peer){if(!sceneRef||!peer?.uid)return;const uid=String(peer.uid),key='peer-'+uid.replace(/[^a-zA-Z0-9_-]/g,'').slice(0,30);livePeers[uid]=peer;const target=(Number(peer.x)||0)/100*WORLD_W,targetY=Number.isFinite(Number(peer.y))?Number(peer.y):GROUND_Y-42;if(peerSprites[uid]){peerSprites[uid].targetX=target;peerSprites[uid].targetY=targetY;return;}const base=/^#[0-9a-f]{6}$/i.test(peer.color||'')?peer.color:'#70b8a0';const sprite=sceneRef.add.sprite(target,targetY,sceneRef.textures.exists('dino')?'dino':key,0).setScale(1.05).setDepth(4);if(sceneRef.textures.exists('dino'))sprite.setTint(hexColor(base));else if(!sceneRef.textures.exists(key))makeNpcTexture(sceneRef,key,base,'#f5e8c9');sprite.setFlipX(!!peer.facing);sprite.anims.play(sceneRef.anims.exists('dino-idle')?'dino-idle':key+'-idle');const label=sceneRef.add.text(target,GROUND_Y-116,String(peer.name||'Dinosaurio').slice(0,18),{fontFamily:'system-ui,sans-serif',fontSize:'13px',fontStyle:'bold',color:'#173c2a',stroke:'#ffffff',strokeThickness:4}).setOrigin(.5).setDepth(6);peerSprites[uid]={sprite,label,targetX:target,targetY:targetY,facing:!!peer.facing,state:String(peer.state||'idle'),crouching:!!peer.crouching,bubble:null,key:sceneRef.anims.exists('dino-idle')?'dino':key};onlineCount();}
function removeRemotePeer(uid){const p=peerSprites[String(uid)];if(p){p.sprite.destroy();p.label.destroy();p.bubble?.destroy();delete peerSprites[String(uid)];}delete livePeers[String(uid)];onlineCount();}
function handleLiveMessage(m){if(!m)return;if(m.type==='replaced'){liveFeed('⚠️ Esta sesión se ha cerrado porque has abierto el juego en otra ventana.');return;}if(m.type==='welcome'){Object.keys(peerSprites).forEach(removeRemotePeer);livePeers={};(m.peers||[]).forEach(addRemotePeer);onlineCount();liveFeed('🌐 Plaza compartida: conectado.');return;}if(m.type==='joined'){addRemotePeer(m.peer);liveFeed('🦕 '+m.peer.name+' ha entrado al mundo.');return;}if(m.type==='left'){removeRemotePeer(m.uid);liveFeed('👋 '+(m.name||'Un jugador')+' se ha marchado.');return;}if(m.type==='move'){const p=peerSprites[String(m.uid)];if(p){p.targetX=(Number(m.x)||0)/100*WORLD_W;p.targetY=Number.isFinite(Number(m.y))?Number(m.y):GROUND_Y-42;p.facing=!!m.facing;p.state=String(m.state||'idle');p.crouching=!!m.crouching;p.sprite.setFlipX(p.facing);}return;}if(m.type==='emote'){const p=peerSprites[String(m.uid)];if(p&&sceneRef){const icon={wave:'👋',dance:'💃',jump:'✨',heart:'💚',ball:'⚽',skate:'🛹',joke:'😜',prank:'🤪',challenge:'🤝',accept:'🎮',goal:'🥅'}[m.action]||'👋';p.bubble?.destroy();p.bubble=sceneRef.add.text(p.sprite.x,p.sprite.y-104,icon,{fontSize:'25px'}).setOrigin(.5).setDepth(15);sceneRef.time.delayedCall(1500,()=>{p.bubble?.destroy();p.bubble=null;});}if(m.action==='challenge'){pendingChallenge={uid:String(m.uid||''),id:String(m.challengeId||'')};$('#acceptChallenge').hidden=false;toast('🤝 '+(m.from||'Una mascota')+' te reta a jugar. ¡Acepta desde el botón!');}
 if(m.action==='accept'&&outgoingChallenge&&String(m.challengeId||'')===outgoingChallenge){outgoingChallenge=null;startCoopPlay(m.from||'Tu rival');}
 if(m.action==='goal'){showPetThought('🥅');toast('⚽ ¡Gol en el partido de mascotas!');}
 liveFeed((({ball:'⚽',skate:'🛹',joke:'😜',prank:'🤪',challenge:'🤝',accept:'🎮',goal:'🥅',dance:'💃',jump:'✨',heart:'💚',wave:'👋'})[m.action]||'🎉')+' '+(m.from||'Un jugador')+' está haciendo una actividad.');return;}if(m.type==='chat'){addChatMessage(m.from,m.text);liveFeed('💬 '+m.from+' ha escrito en la plaza.');}}
window.dinomundoLiveHandle=handleLiveMessage;
async function connectLive(roomName='world:dinomundo'){const tg=window.Telegram?.WebApp;if(!tg?.initData){liveFeed('🌐 Abre desde Telegram para jugar online.');return;}if(!onlineRegistered){liveFeed('⚠️ Mascota no registrada online: estás en modo local.');return;}if(liveSocket?.readyState===1&&liveRoom===roomName)return;const previousRoom=liveRoom;if(player&&roomName.startsWith('plot:')&&!previousRoom.startsWith('plot:')){plotReturnX=player.x;plotReturnY=player.y;player.setPosition(700,GROUND_Y-42);player.setVelocity(0,0);}else if(player&&roomName==='world:dinomundo'&&previousRoom.startsWith('plot:')){player.setPosition(plotReturnX??savedWorldX,plotReturnY??GROUND_Y-42);player.setVelocity(0,0);plotReturnX=null;plotReturnY=null;}liveRoom=roomName;if(liveSocket&&liveSocket.readyState<2&&previousRoom!==roomName){try{liveSocket.close(1000,'Cambio de sala');}catch(_){}}if(liveRetry)clearTimeout(liveRetry);try{const res=await fetch('/api/live-ticket',{method:'POST',headers:{'content-type':'application/json','x-telegram-init-data':tg.initData},body:JSON.stringify({room:roomName})});if(!res.ok){const err=await res.json().catch(()=>({}));throw new Error(err.error||'No se pudo validar la sesión');}const data=await res.json();const proto=location.protocol==='https:'?'wss:':'ws:';const socket=new WebSocket(proto+'//'+location.host+'/api/live?ticket='+encodeURIComponent(data.ticket));liveSocket=socket;socket.onopen=()=>{if(liveRoom!==roomName){socket.close();return;}lastNetX=-1;lastNetY=-1;lastNetState='';lastNetFacing=null;lastNetCrouching=null;onlineCount();loadCareRequests();liveFeed(roomName==='world:dinomundo'?'🌐 Conectado a la plaza online.':'🏡 Conectado a una parcela privada.');};socket.onmessage=e=>{try{handleLiveMessage(JSON.parse(e.data));}catch(_){}};socket.onclose=event=>{if(event.code===4001){if(liveSocket===socket)liveSocket=null;onlineCount();liveFeed('⚠️ Esta cuenta ya está abierta en otra sesión.');return;}if(liveRoom!==roomName)return;onlineCount();liveFeed('🔄 Reconectando…');if(liveRetry)clearTimeout(liveRetry);liveRetry=setTimeout(()=>{if(liveRoom===roomName)connectLive(roomName);},3000);};socket.onerror=()=>{try{socket.close();}catch(_){}};}catch(e){if(liveRoom!==roomName)return;liveFeed('🌐 '+e.message);if(liveRetry)clearTimeout(liveRetry);liveRetry=setTimeout(()=>{if(liveRoom===roomName)connectLive(roomName);},4500);}}

class ValleyScene extends Phaser.Scene {
 constructor(){super('valley');}
 createPickupSpark(x,y,tint){for(let i=0;i<10;i++){const dot=this.add.circle(x,y,3+Math.random()*3,tint,.95).setDepth(14);const angle=Math.PI*2*i/10,dist=24+Math.random()*26;this.tweens.add({targets:dot,x:x+Math.cos(angle)*dist,y:y+Math.sin(angle)*dist,alpha:0,scale:.1,duration:420+Math.random()*180,onComplete:()=>dot.destroy()});}}
 createButterflies(){
  this.butterflies=[];
  const palette=[0xff8acb,0x8bd8ff,0xffd66e,0xc5a0ff,0xffa77b];
  for(let i=0;i<12;i++){
   const x=420+i*1080+(i%3)*130,y=GROUND_Y-85-(i%4)*24,tint=palette[i%palette.length];
   const wingL=this.add.ellipse(-8,0,15,20,tint,.94).setStrokeStyle(1,0xffffff,.7);
   const wingR=this.add.ellipse(8,0,15,20,tint,.94).setStrokeStyle(1,0xffffff,.7);
   const body=this.add.ellipse(0,1,4,19,0x493b36,1);
   const dot=this.add.circle(0,-8,3,0x493b36);
   const bug=this.add.container(x,y,[wingL,wingR,body,dot]).setDepth(4.5);
   bug.setScale(.85+(i%3)*.12);
   this.tweens.add({targets:[wingL,wingR],scaleY:.48,duration:115,yoyo:true,repeat:-1,ease:'Sine.easeInOut'});
   this.butterflies.push({obj:bug,baseX:x,baseY:y,phase:i*1.7,active:true,wingL,wingR});
  }
 }
 updateButterflies(time){
  if(!this.butterflies)return;
  for(const b of this.butterflies){
   if(!b.active)continue;
   const x=b.baseX+Math.sin(time/1050+b.phase)*42,y=b.baseY+Math.sin(time/510+b.phase)*18;
   b.obj.setPosition(x,y);
   // La mascota detecta una mariposa cercana y da un salto automático para intentar cazarla.
   const dx=x-player?.x,dy=y-player?.y;
   if(!homeInside&&!isSleeping&&player?.active&&Math.abs(dx)<205&&Math.abs(dy)<190&&player.body?.blocked.down&&time>(this.nextButterflyJumpAt||0)){
    player.setFlipX(dx<0);player.setVelocityY(-520);player.anims.play('dino-jump',true);this.nextButterflyJumpAt=time+1550;
   }
   if(!homeInside&&player?.active&&Math.abs(player.x-x)<112&&Math.abs(player.y-y)<190){
    b.active=false;b.obj.setVisible(false);
    meters.hunger=Math.min(100,meters.hunger+18);meters.happiness=Math.min(100,meters.happiness+7);
    animateAction('eat');this.createPickupSpark(x,y,0xffa6d9);
    toast('🦋 ¡'+petName+' ha cazado y se ha comido una mariposa! +18 hambre');
    updateHud();saveProgress();
    this.time.delayedCall(9500,()=>{if(!b.obj?.active)return;b.baseY=GROUND_Y-105-Math.random()*100;b.phase=Math.random()*6.28;b.active=true;b.obj.setPosition(b.baseX,b.baseY).setVisible(true);});
   }
  }
 }
 create(){
  if(this._dinomundoCreated)return;this._dinomundoCreated=true;
  sceneRef=this; this.physics.world.setBounds(0,0,WORLD_W,GROUND_Y+180);
  this.cameras.main.setBounds(0,0,WORLD_W,GROUND_Y+180);
  const sky=this.add.graphics().setDepth(-10);this.skyLayer=sky;this.lastSkyRefresh=0;
  sky.fillGradientStyle(0x78b9df,0x78b9df,0xd5eff5,0xd5eff5,1);
  sky.fillRect(0,0,WORLD_W,GROUND_Y+30);

  this.localSun=this.add.container(12600,70).setScrollFactor(1).setDepth(20);this.localSun.add([this.add.circle(0,0,24,0xffe58b),this.add.circle(0,0,38,0xffe58b,.18)]);
  this.localMoon=this.add.container(12600,70).setScrollFactor(1).setDepth(20);this.localMoon.add([this.add.circle(0,0,22,0xe5edff),this.add.circle(8,-7,19,0x17284d)]);
  this.weatherClouds=[];
  for(let i=0;i<18;i++){const x=170+i*760,y=80+(i%3)*34,cloud=this.add.container(x,y).setDepth(-5).setScrollFactor(.72,1);cloud.add([this.add.ellipse(0,0,96,28,0xffffff,.48),this.add.ellipse(-23,-8,48,31,0xffffff,.48),this.add.ellipse(18,-10,54,34,0xffffff,.48)]);this.weatherClouds.push(cloud);this.tweens.add({targets:cloud,x:x+260,duration:22000+(i%5)*5000,yoyo:true,repeat:-1,ease:'Sine.easeInOut'});}
  this.weatherRain=[];for(let i=0;i<70;i++){const drop=this.add.line(0,0,0,0,0,15,0x9edbff,.72).setLineWidth(1.6).setScrollFactor(0).setDepth(19);drop.setVisible(false);this.weatherRain.push(drop);}
  this.weatherWind=[];for(let i=0;i<16;i++){const gust=this.add.line(0,0,0,0,22,0,0xe9f7ff,.35).setLineWidth(2).setScrollFactor(0).setDepth(18);gust.setVisible(false);this.weatherWind.push(gust);}

  this.add.circle(12600,70,45,0xfff4c7,.12).setDepth(-9).setScrollFactor(.2,1);
  const night=this.add.rectangle(0,0,WORLD_W,GROUND_Y+30,0x111d42,0).setOrigin(0).setDepth(1.7);this.nightOverlay=night;this.stars=[];for(let i=0;i<46;i++){const star=this.add.circle((i*307)%WORLD_W,22+(i*53)%220,1+(i%2),0xffffff,.8).setDepth(1.75);this.stars.push(star);this.tweens.add({targets:star,alpha:.15,duration:700+(i%6)*180,yoyo:true,repeat:-1,delay:i*40});}
  const far=this.add.container(0,0).setDepth(-7).setScrollFactor(.16,1),mid=this.add.container(0,0).setDepth(-5).setScrollFactor(.38,1);
  for(let i=0;i<54;i++){const x=i*270-120;far.add(this.add.ellipse(x,340+(i%3)*15,520,250+(i%4)*22,i%2?0x648f83:0x739f8b,.8));far.add(this.add.ellipse(x+110,370,430,155,0x8eb58c,.78));mid.add(this.add.ellipse(x+80,395,330,125,i%2?0x4d8757:0x5b965d,.88));}
  for(let i=0;i<110;i++){const x=i*132+40;mid.add([this.add.rectangle(x,397,9,65,0x70503a).setOrigin(.5,1),this.add.ellipse(x,350-(i%4)*8,54,78,i%3?0x326b43:0x3e7b49)]);}
for(let i=0;i<9;i++){const x=400+i*1470,y=220+(i%4)*35,wing=this.add.container(x,y).setDepth(2.4);wing.add([this.add.ellipse(-5,0,12,16,0xffd77b,.8),this.add.ellipse(6,0,12,16,0x9bd9ef,.8),this.add.line(0,-5,0,-5,0,8,0x40513c).setLineWidth(2)]);this.tweens.add({targets:wing,x:x+170,y:y-25,duration:4200+i*260,yoyo:true,repeat:-1,ease:'Sine.easeInOut'});}

  // Casa permanente del jugador y habitación interior transitable.
  const home=this.add.container(1600,GROUND_Y-4).setDepth(2);this.homeExterior=home;
   const room=this.add.container(1600,GROUND_Y-155).setDepth(2.35);room.add([this.add.rectangle(0,0,660,310,0xe8d8b8).setStrokeStyle(10,0x805b43),this.add.rectangle(0,143,660,34,0x9a704e),this.add.rectangle(-205,-58,92,86,0x8ac9d6).setStrokeStyle(8,0xffffff),this.add.rectangle(205,-58,92,86,0x8ac9d6).setStrokeStyle(8,0xffffff),this.add.rectangle(0,-153,660,18,0x805b43)]);room.setVisible(false);this.homeInterior=room;
   const bed=this.add.container(180,105);bed.add([this.add.rectangle(0,0,150,28,0x80543b).setStrokeStyle(4,0x4d352b),this.add.rectangle(0,-16,142,24,0xf0d9ae),this.add.rectangle(-49,-20,42,18,0xfff0d2)]);bed.setDepth(1.5);room.add(bed);
   const bowl=this.add.container(-110,119);bowl.add([this.add.ellipse(0,5,72,30,0x35687c).setStrokeStyle(3,0x244d62),this.add.ellipse(0,-2,67,22,0x83d8ed).setStrokeStyle(3,0xc0eaf4),this.add.ellipse(-10,-5,24,4,0xe2fcff,.85),this.add.text(0,-27,'Agua',{fontSize:'13px',color:'#38596a',fontStyle:'bold'}).setOrigin(.5)]);bowl.setSize(76,48).setInteractive({useHandCursor:true}).on('pointerdown',()=>{if(homeInside)performAction('drink');});room.add(bowl);
   const litter=this.add.container(LITTER_X-1600,116);litter.add([this.add.rectangle(0,0,96,39,0x956b50).setStrokeStyle(4,0x67452e),this.add.rectangle(0,-4,86,25,0xe9c999).setStrokeStyle(2,0xc29d6b)]);this.litterWaste=[];for(let i=0;i<5;i++){const w=this.add.text(-28+(i%3)*26,-7+Math.floor(i/3)*12,'💩',{fontSize:'15px'}).setOrigin(.5).setVisible(i<poopCount);litter.add(w);this.litterWaste.push(w);}this.litterStatus=this.add.text(0,-29,'Arena limpia',{fontSize:'12px',fontStyle:'bold',color:'#67452e'}).setOrigin(.5);litter.add(this.litterStatus);litter.setSize(100,56).setInteractive({useHandCursor:true}).on('pointerdown',()=>{if(homeInside)cleanHouse();});room.add(litter);
  const houseShadow=this.add.ellipse(0,2,300,28,0x263e2d,.24);
  const houseBody=this.add.rectangle(0,-82,210,150,0xd9b987).setStrokeStyle(5,0x76513b);
  const roof=this.add.triangle(0,-177, -130,75,130,75,0,-75,0x8e4d38).setStrokeStyle(5,0x633b30);
  const door=this.add.rectangle(0,-53,43,91,0x714832).setStrokeStyle(4,0x4c3025);
  const knob=this.add.circle(14,-55,4,0xf6d36c);
  const winL=this.add.rectangle(-69,-103,40,38,0x9bd9e8).setStrokeStyle(4,0xffffff);
  const winR=this.add.rectangle(69,-103,40,38,0x9bd9e8).setStrokeStyle(4,0xffffff);
  const sign=this.add.text(0,-222,'MI CASA',{fontFamily:'system-ui',fontSize:'17px',fontStyle:'bold',color:'#fff4d6',stroke:'#553a2b',strokeThickness:5}).setOrigin(.5);
  home.add([houseShadow,houseBody,roof,door,knob,winL,winR,sign]);
  // Gran montaña al fondo del valle, sin muebles ni elementos de la casa.
  this.add.ellipse(13650,GROUND_Y+12,1250,220,0x405e55,1).setDepth(1.08);
  this.add.triangle(13650,GROUND_Y-180,-610,310,0,-410,610,310,0x58766d).setDepth(1.12);
  this.add.triangle(13475,GROUND_Y-145,-390,270,0,-300,390,270,0x789187).setDepth(1.14);
  this.add.triangle(13825,GROUND_Y-145,-390,270,0,-300,390,270,0x3f5e56).setDepth(1.15);
  this.add.triangle(13650,GROUND_Y-420,-135,100,0,-125,135,100,0xe8f0e9).setDepth(1.18);
  this.add.triangle(13590,GROUND_Y-390,-70,55,0,-68,55,55,0xffffff).setDepth(1.19);
  this.add.triangle(13710,GROUND_Y-390,0,-68,70,55,-55,55,0xd3e0d8).setDepth(1.19);
  // Entrada oscura de cueva en la base: hace reconocible el destino al final del camino.
  this.add.ellipse(13650,GROUND_Y-35,290,205,0x293d3b,1).setDepth(1.42);
  this.add.ellipse(13650,GROUND_Y-28,218,166,0x111f27,1).setDepth(1.44);
  this.add.ellipse(13650,GROUND_Y+38,270,24,0x18272a,.85).setDepth(1.46);
  this.add.ellipse(13555,GROUND_Y-44,34,72,0x77c8c0,.42).setDepth(1.47);
  this.add.ellipse(13745,GROUND_Y-55,26,58,0x9b8cff,.38).setDepth(1.47);
  // Pinos pequeños en la base para integrar la montaña en el paisaje.
  [[13280,0x456b51,1.15],[13400,0x315e49,.9],[13900,0x315e49,1.05],[14020,0x456b51,.85]].forEach(([x,c,sc])=>{
   this.add.rectangle(x,GROUND_Y-8*sc,10*sc,34*sc,0x76513b).setDepth(1.28);
   this.add.triangle(x,GROUND_Y-48*sc,-42*sc,26*sc,0,-86*sc,42*sc,26*sc,c).setDepth(1.3);
   this.add.triangle(x,GROUND_Y-75*sc,-34*sc,22*sc,0,-65*sc,34*sc,22*sc,c).setDepth(1.31);
  });
  makeWorldTextures(this);this.createButterflies();
  const ground=this.physics.add.staticGroup();
  const segments=[[0,3920],[4310,WORLD_W]];
  segments.forEach(([a,b])=>{const w=b-a,cx=(a+b)/2;
   const visual=this.add.tileSprite(cx,GROUND_Y+50,w,100,'terrain-texture').setOrigin(.5).setDepth(.05);
   const soil=this.add.rectangle(cx,GROUND_Y+50,w,100,0x76513b,0).setOrigin(.5).setDepth(0);
   for(let q=0;q<Math.floor(w/38);q++){const px=a+12+q*38,py=GROUND_Y+20+(q%4)*17;this.add.ellipse(px,py,8+(q%3)*3,2, q%2?0x9c7956:0x5b8d49,.75).setDepth(.5);}
   this.physics.add.existing(soil,true);soil.body.setSize(w,100);ground.add(soil);
  });
  // River bed and walkable stepping stones: the ground is genuinely interrupted.
  this.add.tileSprite(4115,GROUND_Y+72,390,145,'river-texture').setOrigin(.5).setDepth(-1);
  this.add.tileSprite(4115,GROUND_Y+8,390,18,'river-surface').setOrigin(.5).setDepth(0);
  [3990,4080,4170,4260].forEach((x,i)=>{const stone=this.add.ellipse(x,GROUND_Y+2-(i%2)*8,66,22,0x8e9b91).setStrokeStyle(3,0x687a72);this.physics.add.existing(stone,true);stone.body.setSize(62,18);ground.add(stone);});

  for(let i=0;i<166;i++){const tx=70+i*84;if((tx<3900||tx>4320)&&!(tx>8200&&tx<9500)&&!(tx>11800&&tx<12900)&&!(tx>13300&&tx<14000)){const s=.55+(i%5)*.12;makeTree(this,tx,GROUND_Y-5,s);if(i%2===0)makeBush(this,tx+42,GROUND_Y-3,.62+(i%3)*.14);}}
  // Acantilados del Cañón Rojo y entrada de las Grutas Cristalinas.
  const canyon=this.add.graphics().setDepth(-3);canyon.fillStyle(0x9d6247,1);canyon.beginPath();canyon.moveTo(8050,GROUND_Y+110);canyon.lineTo(8260,245);canyon.lineTo(8410,300);canyon.lineTo(8640,135);canyon.lineTo(8840,270);canyon.lineTo(9050,190);canyon.lineTo(9290,GROUND_Y+110);canyon.closePath();canyon.fillPath();
   // Base rocosa enterrada en el terreno para que el acantilado no parezca flotar.
   canyon.fillStyle(0x744a3a,1);canyon.fillRect(8050,GROUND_Y-2,1240,34);canyon.fillStyle(0xc1845d,.85);canyon.fillTriangle(8260,245,8340,305,8410,300);canyon.fillTriangle(8640,135,8760,265,8840,270);canyon.lineStyle(5,0x714832,.6);canyon.beginPath();canyon.moveTo(8480,310);canyon.lineTo(8510,250);canyon.lineTo(8560,220);canyon.moveTo(8920,330);canyon.lineTo(8960,270);canyon.strokePath();
  const cave=this.add.graphics().setDepth(-2);cave.fillStyle(0x69718a,1);cave.fillEllipse(12420,GROUND_Y-52,380,245);cave.fillStyle(0x34334c,1);cave.fillEllipse(12420,GROUND_Y-34,245,190);cave.fillStyle(0x11182d,1);cave.fillEllipse(12420,GROUND_Y-20,175,155);cave.fillStyle(0x5bc7c3,.3);cave.fillEllipse(12420,GROUND_Y-40,210,165);cave.fillStyle(0x62d8d0,1);for(let i=0;i<8;i++){const x=12280+i*40,y=GROUND_Y-74-(i%3)*22;cave.fillTriangle(x,y,x+12,y+43,x+24,y);}cave.fillStyle(0xa58bff,1);for(let i=0;i<6;i++){const x=12310+i*43,y=GROUND_Y-22-(i%2)*18;cave.fillTriangle(x,y,x+10,y+28,x+20,y);}this.add.circle(12420,GROUND_Y-70,150,0x76d9ff,.09).setDepth(-1.5);
  // Hierba, flores y piedras pequeñas distribuidas por el camino.
  for(let i=0;i<230;i++){const x=45+(i*137)%WORLD_W;if((x>3900&&x<4320)||(x>8200&&x<9500)||(x>11800&&x<12900))continue;const y=GROUND_Y-5-(i%3)*2;const tuft=this.add.graphics().setDepth(1.2);tuft.lineStyle(2,i%5===0?0xc6d66b:0x3e8748,.85);tuft.beginPath();tuft.moveTo(x,y);tuft.lineTo(x-3,y-9-(i%4));tuft.moveTo(x,y);tuft.lineTo(x+4,y-8);tuft.strokePath();if(i%13===0)this.add.circle(x+7,y-10,3,0xffdf8d).setDepth(1.3);}

  // Lago de los Juncos: cubeta hundida bajo la superficie del terreno.
  const lakeX=850,lakeY=GROUND_Y+66;
  this.add.ellipse(lakeX,lakeY+10,690,154,0x76513b,.98).setStrokeStyle(8,0x6e8c52,.98).setDepth(1.05);
  this.add.ellipse(lakeX,lakeY+13,640,142,0x174f70,1).setDepth(1.1);
  this.add.ellipse(lakeX,lakeY+8,620,126,0x247e9b,1).setStrokeStyle(4,0x9acb91,.95).setDepth(1.15);
  this.add.ellipse(lakeX,lakeY+2,560,94,0x369fb0,.96).setDepth(1.2);
  this.add.ellipse(lakeX-75,lakeY-3,190,12,0xc9f7ec,.34).setDepth(1.3);
  for(let i=0;i<13;i++){const rx=lakeX-250+(i*43)%500,ry=lakeY+3+(i%4)*13;const ripple=this.add.ellipse(rx,ry,25+(i%3)*8,4,0xd9ffff,.52).setDepth(1.35);this.tweens.add({targets:ripple,scaleX:1.9,alpha:0,duration:1900+(i%4)*260,repeat:-1,delay:i*105});}
  for(const side of [-1,1])for(let i=0;i<9;i++){const rx=lakeX+side*(285+i%3*13),ry=GROUND_Y-5-(i%3)*5;const reeds=this.add.graphics().setDepth(1.7);reeds.lineStyle(3,0x3c7547,.95);reeds.beginPath();reeds.moveTo(rx,ry+18);reeds.lineTo(rx+side*(i%2?7:-5),ry-13-(i%4)*5);reeds.strokePath();reeds.fillStyle(i%2?0xb7a65a:0x8eaa55,1);reeds.fillEllipse(rx+side*2,ry-14,7,12);}
  this.lake=this.add.zone(lakeX,GROUND_Y-8,610,100);this.physics.world.enable(this.lake);this.lake.body.setAllowGravity(false);this.lake.body.setImmovable(true);
  // River: visible water with a shallow bank and a trigger zone.
  for(let i=0;i<12;i++){const ripple=this.add.ellipse(3940+i*30,GROUND_Y+15+(i%3)*5,34,7,0xd7ffff,.75).setDepth(1);this.tweens.add({targets:ripple,scaleX:1.8,alpha:0,duration:1800+(i%4)*250,repeat:-1,delay:i*120});}for(const x of [3932,4300]){const reeds=this.add.graphics().setDepth(1.05);reeds.lineStyle(3,0x3c7b4d,.9);for(let i=0;i<5;i++){reeds.beginPath();reeds.moveTo(x+i*5,GROUND_Y+7);reeds.lineTo(x-4+i*8,GROUND_Y-18-(i%3)*7);reeds.strokePath();}}this.river=this.add.zone(4115,GROUND_Y-22,390,90);this.physics.world.enable(this.river);this.river.body.setAllowGravity(false);this.river.body.setImmovable(true);
  makeDinoTexture(this); makeAppleTexture(this);makeGemTexture(this);
  lastAgeStage=ageInfo().stage;player=this.physics.add.sprite(homeInside?1600:savedWorldX,GROUND_Y-42,'dino',0).setDepth(4).setScale(1.05*ageInfo().scale);player.anims.play('dino-idle');if(homeInside){const resumeX=isSleeping?BED_SLEEP_X:1600;player.setPosition(resumeX,GROUND_Y-62);player.body?.reset(resumeX,GROUND_Y-62);player.body?.setAllowGravity(false);player.body?.setVelocity(0,0);this.homeExterior?.setVisible(false);this.homeInterior?.setVisible(true);document.querySelector('#game')?.classList.add('home-mode');this.cameras.main.setBounds(1260,0,680,GROUND_Y+180);if(isSleeping){player.anims.play('dino-sleep',true);player.setTint(0xb7c9bd);player.setAngle(7);}const rest=$('#rest');if(rest)rest.textContent=isSleeping?'☀️ Despertar':'🌙 Dormir';const home=$('#home');if(home){home.textContent='🚪 Salir';home.classList.add('home-active');}updateHomeDecorUI();}
  player.setCollideWorldBounds(true);player.setBounce(0);player.setDragX(1050);player.setMaxVelocity(310,900);player.body.setSize(55,58).setOffset(17,12);this.wasGrounded=true;this.lastFootstep=0;this.lastOnGround=-Infinity;this.landingAt=-Infinity;this.jumpBufferedUntil=-Infinity;moodIcon=this.add.text(22,22,'😊',{fontFamily:'system-ui',fontSize:'24px',stroke:'#ffffff',strokeThickness:3}).setOrigin(0,0).setScrollFactor(0).setDepth(10000);
  this.physics.add.collider(player,ground);
  this.cameras.main.startFollow(player,true,.15,.13);this.cameras.main.setDeadzone(84,58);
  apples=this.physics.add.staticGroup();
  for(let i=0;i<100;i++){const x=260+i*128+(i%3)*17;if(x>3900&&x<4320)continue;const a=apples.create(x,GROUND_Y-64,'apple');a.refreshBody();}
  this.physics.add.overlap(player,apples,(p,a)=>{a.destroy();score++;inventory++;earnWallet('apples','apple:'+Math.round(a.x));meters.happiness=Math.min(100,meters.happiness+2);progressDaily('apples');this.createPickupSpark(a.x,a.y,0xffd76b);toast('🍎 Manzana guardada.');updateHud();saveProgress();});const gemsGroup=this.physics.add.staticGroup();[1450,3440,6150,8350,10800,13200].forEach(x=>{const gem=gemsGroup.create(x,GROUND_Y-72,'gem').setScale(1.05);gem.refreshBody();this.tweens.add({targets:gem,angle:360,duration:2600,repeat:-1});});this.physics.add.overlap(player,gemsGroup,(p,g)=>{const gx=g.x,gy=g.y;g.destroy();gems++;earnWallet('diamonds','gem:'+gx);meters.happiness=Math.min(100,meters.happiness+5);this.createPickupSpark(gx,gy,0x6fffe0);toast('💎 ¡Cristal raro encontrado!');updateHud();saveProgress();});
  const pals=[['Pipo',1050,'#e6a05d','#fff0c7'],['Luna',2920,'#b68bd8','#f4ddff'],['Tito',5480,'#68b7d9','#d9f6ff'],['Nube',7600,'#d58aa2','#ffe0ea'],['Roco',10100,'#d28b62','#f7d2a4'],['Brisa',12600,'#8abf9b','#e2f5d8']];
  pals.forEach(([name,x,c,accent],i)=>{
   const key='npc-'+name.toLowerCase();makeNpcTexture(this,key,c,accent);
   const npc=this.physics.add.sprite(x,GROUND_Y-51,key,0).setDepth(4).setScale(1.02);
   npc.setCollideWorldBounds(true);npc.body.setAllowGravity(false);npc.body.setImmovable(true);npc.body.setSize(48,64).setOffset(27,25);npc.anims.play(key+'-idle');
   const label=this.add.text(x,GROUND_Y-116,name,{fontFamily:'system-ui,sans-serif',fontSize:'14px',fontStyle:'bold',color:'#173c2a',stroke:'#ffffff',strokeThickness:4}).setOrigin(.5).setDepth(6);
   npcs.push({name,x,key,homeX:x,nextMove:0,moveUntil:0,direction:0,obj:npc,label,message:name==='Pipo'?'¡Hola! ¿Vienes a jugar?':name==='Luna'?'He visto manzanas cerca del río.':name==='Brisa'?'¡Hay secretos en el bosque!':'¡Vamos a explorar!'});
  });
  cursors=this.input.keyboard.createCursorKeys();keys=this.input.keyboard.addKeys('A,D');
  this.input.on('pointerdown',(pointer)=>{if(pointer.y>this.scale.height-12)return;touchDirection=pointer.x<this.scale.width/2?-1:1;});
  this.input.on('pointerup',()=>{touchDirection=0;});this.input.on('pointerout',()=>{touchDirection=0;});
  nextPetThought=this.time.now+6500+Math.random()*3500;
  // Phaser invoca update() automáticamente: no registrar un segundo listener.
  connectLive();
 }


  renderHomeDecor(){
   this.homeDecorObjects?.forEach(o=>o.destroy());this.homeDecorObjects=[];
   if(!homeInside)return;
   const place=(key,w,h,draw)=>{const p=homeDecorPositions[key]||{x:1600,y:400},group=this.add.container(p.x,p.y);draw(group);group.setSize(w,h).setInteractive({useHandCursor:true});this.input.setDraggable(group);group.setDepth(2.65);this.homeDecorObjects.push(group);};
   if(homeDecor.rug)place('rug',260,38,o=>{o.add([this.add.ellipse(0,0,260,34,0xb65f55,.9).setStrokeStyle(3,0x81433e),this.add.ellipse(0,0,230,22,0xe7bd87,.85)]);});
   if(homeDecor.plant)place('plant',60,105,o=>{o.add([this.add.rectangle(0,35,48,38,0x9b5938).setStrokeStyle(3,0x633e2d),this.add.ellipse(0,-17,48,54,0x3e8b50),this.add.ellipse(-25,-8,28,37,0x5ca85b),this.add.ellipse(24,-9,28,37,0x347d48)]);});
   if(homeDecor.lamp)place('lamp',55,125,o=>{o.add([this.add.rectangle(0,25,8,90,0x74503a),this.add.circle(0,-26,23,0xffd77b,.9),this.add.circle(0,-26,40,0xffe6a3,.12)]);});
   if(homeDecor.toy)place('toy',40,42,o=>{o.add([this.add.circle(0,0,15,0xe96c65).setStrokeStyle(3,0x9d4544),this.add.circle(-6,-6,4,0xffe6a3),this.add.circle(7,-6,4,0xffe6a3)]);});
   if(homeDecor.shelf)place('shelf',110,75,o=>{o.add([this.add.rectangle(0,0,100,12,0x84583c),this.add.rectangle(-35,-21,20,30,0x6f9c68),this.add.rectangle(-3,-21,20,30,0xd18c52),this.add.rectangle(29,-21,20,30,0x7797b8)]);});
   if(!this.homeDragBound){this.homeDragBound=true;this.input.on('drag',(pointer,obj,dragX,dragY)=>{if(!homeInside||!this.homeFurnitureObjects?.includes(obj))return;obj.x=Phaser.Math.Clamp(dragX,1300,1900);obj.y=Phaser.Math.Clamp(dragY,GROUND_Y-185,GROUND_Y-25);});this.input.on('dragend',(pointer,obj)=>{if(!homeInside||!this.homeFurnitureObjects?.includes(obj))return;const key=obj.getData('furnitureKey');if(key)homeDecorPositions[key]={x:obj.x,y:obj.y};const value=JSON.stringify({items:homeDecor,positions:homeDecorPositions});try{localStorage.setItem('dinomundo-home-decor-v1',value);}catch(_){}if(telegramCloud()?.setItem)cloudSet('dinomundo-home-decor-v1',value);toast('🪑 Mueble colocado.');});}
   this.homeFurnitureObjects=this.homeDecorObjects;
   this.homeFurnitureObjects.forEach(obj=>{const key=Object.keys(homeDecor).find(k=>homeDecor[k]&&homeDecorPositions[k]&&homeDecorPositions[k].x===obj.x&&homeDecorPositions[k].y===obj.y);if(key)obj.setData('furnitureKey',key);});
  }
  applyLocalWeather(w){
   this.currentWeather=w||null;
   const code=Number(w?.weather_code??0),cloud=Number(w?.cloud_cover??0),wind=Number(w?.wind_speed_10m??0);
   this.weatherClouds?.forEach((cl,i)=>cl.setAlpha(Math.max(.04,Math.min(.92,cloud/100*.9+(i%3)*.025))));
   const rainy=[51,53,55,56,57,61,63,65,66,67,71,73,75,77,80,81,82,85,86,95,96,99].includes(code);
   this.weatherRain?.forEach(d=>d.setVisible(rainy&&!homeInside));
   this.weatherWind?.forEach(d=>d.setVisible(wind>=18&&!homeInside));
  }
  updateWeatherEffects(time,delta){
   const w=this.currentWeather||localWeather,now=w?.time?new Date(w.time):new Date(),hour=now.getHours()+now.getMinutes()/60;
   const isDay=w&&typeof w.is_day==='number'?w.is_day===1:(hour>=6.5&&hour<20.5);
   const cloudCover=Number(w?.cloud_cover??0);this.localSun?.setVisible(isDay&&cloudCover<78);
   this.localMoon?.setVisible(!isDay&&cloudCover<82);
   this.nightOverlay?.setAlpha(isDay?0:.32);
   this.stars?.forEach(st=>st.setAlpha(isDay?0:.72));
   if(this.skyLayer&&time-this.lastSkyRefresh>30000){
    const cloudy=Number(w?.cloud_cover??0)>65,rainy=[51,53,55,61,63,65,80,81,82,95,96,99].includes(Number(w?.weather_code));
    const top=!isDay?0x101b39:rainy?0x637b8b:cloudy?0x91aebc:0x78b9df;
    const bottom=!isDay?0x35415e:rainy?0xa2adb2:cloudy?0xd2dfe0:0xd5eff5;
    this.skyLayer.clear();this.skyLayer.fillGradientStyle(top,top,bottom,bottom,1);this.skyLayer.fillRect(0,0,WORLD_W,GROUND_Y+30);this.lastSkyRefresh=time;
   }
   const code=Number(w?.weather_code??0),snow=[71,73,75,77,85,86].includes(code),wind=Number(w?.wind_speed_10m??0),direction=Number(w?.wind_direction_10m??270);const precip=[51,53,55,56,57,61,63,65,66,67,71,73,75,77,80,81,82,85,86,95,96,99].includes(code);this.weatherRain?.forEach(d=>d.setVisible(precip&&!homeInside));this.weatherWind?.forEach(d=>d.setVisible(wind>=18&&!homeInside));
   const vx=Math.cos(direction*Math.PI/180)*wind*delta*.012;
   const width=this.scale.width,height=this.scale.height;
   this.weatherRain?.forEach((d,i)=>{if(!d.visible)return;let x=d.x+vx+delta*.015,y=d.y+delta*(snow?.12:.62);if(y>height+25){y=-20;x=Math.random()*width;}if(x< -20)x=width+20;if(x>width+20)x=-20;d.setPosition(x,y);d.setTo(0,0,snow?1:3,snow?5:15);});
   this.weatherWind?.forEach((d,i)=>{if(!d.visible)return;const y=(i*41+(time*.025))%height,x=(i*89+time*.12)%width;d.setPosition(x,y);d.setTo(0,0,18+Math.min(30,wind),0);});
   if(homeInside){this.weatherRain?.forEach(d=>d.setVisible(false));this.weatherWind?.forEach(d=>d.setVisible(false));}
  }

 update(time,delta){
  if(!player||hiddenAt)return;
  if(resumeClock){lastHud=time;lastSave=time;resumeClock=false;delta=0;}
  this.updateWeatherEffects(time,delta);this.updateButterflies(time);
  if(homeInside){player.setX(Phaser.Math.Clamp(player.x,1300,1900));player.setY(GROUND_Y-62);player.body?.setAllowGravity(false);player.body?.setVelocityY(0);player.body?.setAccelerationY(0);}else if(player.body&&!player.body.allowGravity){player.body.setAllowGravity(true);}
  player.setDepth(3+player.y/1000+0.001);if(moodIcon)moodIcon.setPosition(22,22).setDepth(10000);
  npcs.forEach(n=>{n.obj.setDepth(3+n.obj.y/1000);n.label.setPosition(n.obj.x,n.obj.y-65).setDepth(5+n.obj.y/1000);});
  const lifeStage=ageInfo().stage,readTime=Date.now();
  const manualLeft=cursors.left.isDown||keys.A.isDown||touchDirection<0,manualRight=cursors.right.isDown||keys.D.isDown||touchDirection>0;
  const manual=manualLeft||manualRight;
  if(manual){autoWalkDirection=0;autoWalkUntil=0;nextAutoBehavior=time+5000;if(specialAnim)specialAnim='';}
  if(autoWalkDirection&&time>=autoWalkUntil)autoWalkDirection=0;
  if(specialAnim&&readTime>=specialAnimUntil)specialAnim='';
  const bed=!!this.bedWalk;
  const acting=Object.values(dinoCareAnimations).includes(specialAnim);
  const canTravel=!isSleeping&&!bed&&!acting;
  const left=canTravel&&(manualLeft||(!manualRight&&autoWalkDirection<0)),right=canTravel&&(manualRight||(!manualLeft&&autoWalkDirection>0));
  const topSpeed=({Bebé:260,Joven:310,Adulto:290,Anciano:205})[lifeStage];
  player.setMaxVelocity(!manual&&autoWalkDirection?105:meters.energy<15?topSpeed*.68:topSpeed,900);
  if(isSleeping){lastActivity='sleep';player.setAccelerationX(0);player.setVelocityX(0);meters.energy=Math.min(100,meters.energy+(homeInside?1.15:.22)*delta/1000);}
  else if(bed||acting){player.setAccelerationX(0);player.setVelocityX(0);}
  else if(left!==right){const direction=left?-1:1;player.setAccelerationX(direction*(meters.energy<15?620:920));player.setFlipX(left);}else{player.setAccelerationX(0);}
  const onFloor=homeInside||!!player.body.blocked.down;
  if(onFloor)this.lastOnGround=time;
  const justDown=Phaser.Input.Keyboard.JustDown;
  if(justDown(cursors.up)||justDown(cursors.space))queueDinoJump();
  const buffered=time<=this.jumpBufferedUntil;
  const riverJump=onFloor&&(left||right)&&player.x>3860&&player.x<4370&&time>=nextAutoJump;
  const jump=!homeInside&&!isSleeping&&!bed&&((buffered&&time-this.lastOnGround<95)||riverJump);
  if(jump){
   this.jumpBufferedUntil=-Infinity;this.lastOnGround=-Infinity;nextAutoJump=time+680;
   if(acting)specialAnim='';
   player.setVelocityY(lifeStage==='Anciano'?-510:lifeStage==='Bebé'?-530:-570);
  }
  const grounded=onFloor&&!jump;
  if(grounded&&!this.wasGrounded&&!homeInside){this.landingAt=time;makeDinoDust(this,4,player.body.bottom);}
  if(grounded&&!homeInside&&Math.abs(player.body.velocity.x)>95&&time-this.lastFootstep>170){this.lastFootstep=time;makeDinoDust(this,1,player.body.bottom);}
  this.wasGrounded=grounded;
  const landing=grounded&&time-this.landingAt<160;
  const amount=landing?1-(time-this.landingAt)/160:0;
  const breathe=1+Math.sin(time/(lifeStage==='Anciano'?720:lifeStage==='Bebé'?360:460))*.012;
  const baseScale=1.05*ageInfo().scale*(crouching?.84:1)*breathe;
  player.setScale(baseScale*(1+amount*.10),baseScale*(1-amount*.13));
  let pose=dinoMotionPose({sleep:isSleeping,bed,grounded,vy:player.body.velocity.y,vx:player.body.velocity.x,landing,action:specialAnim,mood:currentMood});
  if(grounded&&!bed&&!isSleeping&&!specialAnim&&Math.abs(player.body.velocity.x)<13&&!landing){
   if(player.anims.currentAnim?.key==='dino-blink'&&player.anims.isPlaying)pose='dino-blink';
   else if(time>=nextBlinkAt){nextBlinkAt=time+3600+Math.random()*5200;pose='dino-blink';}
  }
  if(player.anims.currentAnim?.key!==pose)player.anims.play(pose,true);
  
  if(!bed&&!isSleeping&&(homeInside||player.body.blocked.down)&&Math.abs(player.body.velocity.x)<8&&time>nextPetThought&&(!specialAnim||Date.now()>specialAnimUntil)){
   nextPetThought=time+8500+Math.random()*7500;
   const nearby=npcs.reduce((best,n)=>Math.abs(n.x-player.x)<Math.abs((best?.x??Infinity)-player.x)?n:best,null);
   const moodActions=currentMood==='Feliz'?['💚','✨','🎵','🦋']:currentMood==='Triste'||currentMood==='Agotado'?['🥺','💤','☁️']:['👀','🍃','🦋','✨','😊'];
   showPetThought(moodActions[Math.floor(Math.random()*moodActions.length)]);
   if(nearby&&Math.abs(nearby.x-player.x)<520){player.setFlipX(nearby.x<player.x);if(Math.abs(nearby.x-player.x)<180&&Math.random()<.45){showPetThought('👋');if(liveSocket?.readyState===1)liveSocket.send(JSON.stringify({type:'emote',action:'wave'}));}}
   if(currentMood==='Feliz'&&Math.random()<.38){specialAnim='dino-happy';specialAnimUntil=Date.now()+950;player.anims.play('dino-happy',true);sceneRef.tweens.add({targets:player,angle:player.flipX?-5:5,duration:140,yoyo:true,repeat:2,onComplete:()=>player?.setAngle(0)});}
  }
  // Motor autónomo: pequeños gestos y decisiones espontáneas cuando el jugador no lo dirige.
  if(!bed&&!isSleeping&&grounded&&Math.abs(player.body.velocity.x)<8&&!manualLeft&&!manualRight&&(!specialAnim||Date.now()>specialAnimUntil)){
   if(!nextAutoBehavior)nextAutoBehavior=time+4200+Math.random()*4200;
   if(time>=nextAutoBehavior){
    const age=ageInfo();const interval=age.stage==='Bebé'?5200:age.stage==='Joven'?6800:age.stage==='Adulto'?8500:10500;nextAutoBehavior=time+interval+Math.random()*(age.stage==='Bebé'?5200:age.stage==='Joven'?6500:age.stage==='Adulto'?8000:9500);
    // Personalidad estable derivada del nacimiento; necesidades tienen prioridad.
    const personality=(Math.abs(Math.floor(bornAt/1000))%101)/100;
    const needs=[['thirst','💧'],['hunger','🍖'],['energy','🥱'],['clean','🫧'],['happiness','💚']].sort((a,b)=>meters[a[0]]-meters[b[0]]);
    const [need,icon]=needs[0];
    const urgent=meters[need]<40;
    const tired=meters.energy<40;
    const curious=!urgent&&!tired&&(age.stage==='Bebé'||age.stage==='Joven'||personality>.55);
    const choice=Math.random();
    const x=player.x,water=homeInside||(x>530&&x<1170)||(x>3930&&x<4300);
    const nearby=npcs.find(n=>Math.abs(n.x-x)<150);
    // Reacciones locales: no teletransportar ni consumir inventario.
    if(water&&meters.thirst<45){
     specialAnim='dino-sad';specialAnimUntil=Date.now()+1100;showPetThought('💧');
    }else if(homeInside&&meters.energy<45){
     specialAnim='dino-sleep';specialAnimUntil=Date.now()+1600;showPetThought('🏡');
    }else if(!urgent&&nearby&&choice<.35){
     player.setFlipX(nearby.x<x);specialAnim='dino-happy';specialAnimUntil=Date.now()+1100;showPetThought('👋');
    }else if(!urgent&&!homeInside&&choice<.20){
     showPetThought(x>11800?'💎':x>8500?'🪨':x>4300?'🌲':water?'💧':x>2500?'🌄':'🦋');
     specialAnim='dino-blink';specialAnimUntil=Date.now()+350;
    }else if(urgent&&need==='energy'||tired&&choice<.65){
     specialAnim='dino-sleep';specialAnimUntil=Date.now()+1400;showPetThought('🥱');
    }else if(urgent){
     showPetThought(icon);
     if(need==='thirst'&&!homeInside&&Math.abs(player.x-850)<420&&Math.abs(player.x-850)>85&&meters.energy>25){
      autoWalkDirection=player.x<850?1:-1;autoWalkUntil=time+Math.min(900,Math.abs(player.x-850)*4);
     }else{
      specialAnim='dino-sad';specialAnimUntil=Date.now()+1100;
     }
    }else if(choice<(curious?.48:.25)&&meters.energy>45){
     autoWalkDirection=player.x<(homeInside?1350:180)?1:player.x>(homeInside?1850:WORLD_W-180)?-1:Math.random()<.5?-1:1;
     autoWalkUntil=time+450+Math.random()*(curious?1000:450);
     showPetThought('🍃');
    }else if(choice<.72){
     player.setFlipX(Math.random()<.5);showPetThought('👀');
    }else if(meters.happiness>65&&meters.energy>50){
     specialAnim=curious?'dino-dance':'dino-happy';specialAnimUntil=Date.now()+1200;showPetThought('✨');
    }else{
     specialAnim='dino-blink';specialAnimUntil=Date.now()+800;
    }
   }
  }
  if(homeInside&&!bed&&!isSleeping&&!manualLeft&&!manualRight&&!actionLock&&(!specialAnim||Date.now()>=specialAnimUntil)&&Date.now()>=nextPottyAt){
    const dx=LITTER_X-player.x;
    if(Math.abs(dx)<55){autoWalkDirection=0;autoWalkUntil=0;player.setAccelerationX(0);player.setVelocityX(0);addLitterWaste();}
    else if(!autoWalkDirection){autoWalkDirection=dx<0?-1:1;autoWalkUntil=time+700;}
   }
   if(time-lastHud>1000){const seconds=Math.min(3,(time-lastHud)/1000);meters.hunger=Math.max(0,meters.hunger-(homeInside ? .08 : .16)*seconds);meters.thirst=Math.max(0,meters.thirst-(homeInside ? .1 : .2)*seconds);meters.clean=Math.max(0,meters.clean-.04*seconds);meters.happiness=Math.max(0,meters.happiness-(.055+(homeInside?poopCount*.012:0))*seconds);if(!isSleeping)meters.energy=Math.max(0,meters.energy-(Math.abs(player.body.velocity.x)>20?.12:.025)*seconds);updateHud();refreshMood();lastHud=time;}
  if(time-lastSave>12000){savedWorldX=homeInside?homeReturnX:player.x;saveProgress();lastSave=time;}savedWorldX=homeInside?homeReturnX:player.x;
  npcs.forEach(n=>{if(time>n.nextMove){n.direction=Math.random()<.5?-1:1;n.moveUntil=time+900+Math.random()*1800;n.nextMove=n.moveUntil+1200+Math.random()*2400;n.obj.setFlipX(n.direction<0);}if(time<n.moveUntil){if(Math.abs(n.obj.x-n.homeX)>180)n.direction=n.obj.x>n.homeX?-1:1;n.obj.setVelocityX(n.direction*42);if(n.obj.anims.currentAnim?.key!==n.key+'-walk')n.obj.anims.play(n.key+'-walk',true);}else{n.obj.setVelocityX(0);if(n.obj.anims.currentAnim?.key!==n.key+'-idle')n.obj.anims.play(n.key+'-idle',true);}n.x=n.obj.x;});
  const near=npcs.find(n=>Math.abs(n.x-player.x)<90);
  if(near&&lastNearbyNpc!==near.name){lastNearbyNpc=near.name;near.obj.setFlipX(player.x<near.x);toast('💬 '+near.name+': '+near.message);}else if(!near)lastNearbyNpc='';
  if(liveSocket?.readyState===1&&time-lastNetSend>100){const nx=Math.round(player.x/WORLD_W*1000)/10,ny=Math.round(player.y),state=!player.body.blocked.down?'jump':isSleeping?'sleep':specialAnim&&Date.now()<specialAnimUntil?specialAnim.replace('dino-',''):Math.abs(player.body.velocity.x)>10?'run':currentMood==='Feliz'?'happy':['Triste','Agotado','Sediento','Hambriento','Incómodo'].includes(currentMood)?'sad':'idle',facing=!!player.flipX;if(Math.abs(nx-lastNetX)>.12||Math.abs(ny-lastNetY)>3||state!==lastNetState||facing!==lastNetFacing||!!crouching!==lastNetCrouching){liveSocket.send(JSON.stringify({type:'move',x:nx,y:ny,facing,state,crouching:!!crouching}));lastNetX=nx;lastNetY=ny;lastNetState=state;lastNetFacing=facing;lastNetCrouching=!!crouching;}lastNetSend=time;}
  Object.values(peerSprites).forEach(p=>{const moving=Math.abs(p.targetX-p.sprite.x)>3||Math.abs(p.targetY-p.sprite.y)>3;p.sprite.x=Phaser.Math.Linear(p.sprite.x,p.targetX,.22);p.sprite.y=Phaser.Math.Linear(p.sprite.y,p.targetY,.28);p.sprite.setFlipX(!!p.facing);const animMap={idle:'dino-idle',run:'dino-run',jump:'dino-jump',sleep:'dino-sleep',happy:'dino-happy',sad:'dino-sad',eat:'dino-eat',drink:'dino-drink',dance:'dino-dance',blink:'dino-blink'};const anim=animMap[p.state]||(moving?(p.key==='dino'?'dino-run':p.key+'-walk'):(p.key==='dino'?'dino-idle':p.key+'-idle'));if(p.sprite.anims.currentAnim?.key!==anim)p.sprite.anims.play(anim,true);p.sprite.setScale(1.05,p.crouching?.88:1.05);if(p.state==='sleep')p.sprite.setTint(0x9eb7d5);else if(p.state==='happy')p.sprite.setTint(0xffe39a);else if(p.state==='sad')p.sprite.setTint(0xb7c5d8);else p.sprite.clearTint();p.label.setPosition(p.sprite.x,p.sprite.y-66).setDepth(6+p.sprite.y/1000);if(p.bubble)p.bubble.setPosition(p.sprite.x,p.sprite.y-104);});

  const zone=homeInside?'🏡 Mi casa':player.x>11800?'💎 Grutas Cristalinas':player.x>8500?'🪨 Cañón Rojo':player.x>4300?'🌲 Bosque Antiguo':player.x>3900&&player.x<4320?'💧 Riachuelo':player.x>530&&player.x<1170?'🏞️ Lago de los Juncos':player.x>2500?'🌄 Colinas Doradas':'🌳 Valle Verde';$('#zone').textContent=zone;if(!homeInside&&dailyQuest?.kind==='explore'&&!dailyQuest.visited.includes(zone)){dailyQuest.visited.push(zone);progressDaily('explore');}
  this.nearNpc=near;
 }
}
const config={type:Phaser.AUTO,parent:'scene',width:960,height:540,backgroundColor:'#a9ddf3',physics:{default:'arcade',arcade:{gravity:{y:1250},debug:false}},scale:{mode:Phaser.Scale.RESIZE,autoCenter:Phaser.Scale.CENTER_BOTH},render:{antialias:true,pixelArt:false},scene:[ValleyScene]};

document.addEventListener('contextmenu',e=>{if(e.target.closest('#game button,#joystick'))e.preventDefault();});
document.addEventListener('selectstart',e=>{if(e.target.closest('#game'))e.preventDefault();});

async function registerOnlinePet(){const tg=window.Telegram?.WebApp;if(!tg?.initData)return false;const response=await fetch('/api/setup',{method:'POST',headers:{'content-type':'application/json','x-telegram-init-data':tg.initData},body:JSON.stringify({name:petName,species:'Dinosaurio',sex:sex==='macho'?'male':'female',color})});if(!response.ok){let detail='No se pudo registrar la mascota online.';try{const data=await response.json();detail=data.error||detail;}catch(_){}throw new Error(detail);}return true;}
async function startGame(){
 if(gameStarted)return;if(cloudRestorePending){toast('☁️ Recuperando tu partida de Telegram…');return;}saveCreation();gameStarted=true;$('#petTitle').textContent=petName;saveProgress();
 $('#creation').hidden=true;$('#game').hidden=false;
 const webApp=window.Telegram?.WebApp;try{webApp?.ready?.();webApp?.expand?.();}catch(error){console.warn('Telegram no pudo ajustar la pantalla',error);}
 try{if(window.__dinomundoPhaserGame){window.__dinomundoPhaserGame.destroy(true);}window.__dinomundoPhaserGame=new Phaser.Game(config);updateHud();}
 catch(error){gameStarted=false;liveFeed('⚠️ No se pudo iniciar el mundo: '+(error?.message||error));console.error('Error iniciando Dinomundo',error);return;}
 if(webApp?.initData){liveFeed('🌐 Registrando tu dinosaurio en la plaza…');registerOnlinePet().then(ok=>{onlineRegistered=ok;}).catch(error=>{onlineRegistered=false;liveFeed('⚠️ '+error.message+' La partida local sigue disponible.');});}
}
$('#start').addEventListener('click',startGame);
$('#weather').addEventListener('click',activateLocalWeather);$('#home').addEventListener('click',enterOrLeaveHome);
document.querySelectorAll('[data-home-decor]').forEach(b=>b.addEventListener('click',()=>toggleHomeDecor(b.dataset.homeDecor)));
// El salto es automático al cruzar el riachuelo; no hay botón dedicado.
function wakeUp(){isSleeping=false;lastActivity='awake';$('#rest').textContent='🌙 Dormir';if(player){player.clearTint();player.setAngle(0);player.setScale(1.05*ageInfo().scale);}toast('☀️ ¡A despertar, '+petName+'!');saveProgress();}

function performAction(kind){
 if(!player||!sceneRef||sceneRef.bedWalk)return;
 lastActivity=kind;
 if(isSleeping){if(kind==='sleep'){wakeUp();return;}wakeUp();}
 if(actionLock)return;actionLock=true;setTimeout(()=>actionLock=false,450);
 const x=player.x,nearRiver=x>3930&&x<4300,nearLake=x>530&&x<1170,nearNpc=npcs.find(n=>Math.abs(n.x-x)<115);
 if(kind==='eat'){
   if(inventory<1){toast('🎒 No tienes comida. Recoge manzanas por el valle.');return;}
   inventory--;nextPottyAt=Math.min(nextPottyAt,Date.now()+20*60000);meters.hunger=Math.min(100,meters.hunger+32);meters.happiness=Math.min(100,meters.happiness+5);animateAction('eat');player.setTint(0xffe6a3);
   sceneRef.time.delayedCall(350,()=>player?.clearTint());toast('😋 '+petName+' se come una manzana.'); 
 }else if(kind==='drink'){
   if(!nearRiver&&!nearLake&&!homeInside){toast('💧 Acércate al Lago de los Juncos, al riachuelo o vuelve a casa para beber.');return;}
   meters.thirst=Math.min(100,meters.thirst+(homeInside?30:42));meters.energy=Math.min(100,meters.energy+4);animateAction('drink');
   if(nearLake){for(let i=0;i<5;i++){const drop=sceneRef.add.circle(player.x+(Math.random()-.5)*24,GROUND_Y+8,3,0xc9f7ff,.9).setDepth(7);sceneRef.tweens.add({targets:drop,y:drop.y-12,alpha:0,scale:.4,duration:420+Math.random()*180,onComplete:()=>drop.destroy()});}}
   toast(homeInside?'🥣 '+petName+' bebe de su cuenco en casa.':nearLake?'🏞️ '+petName+' se acerca a la orilla y bebe del lago.':'💧 '+petName+' bebe agua fresca del riachuelo.');
 }else if(kind==='wash'){
   if(!nearRiver&&!nearLake&&!homeInside){toast('🫧 Acércate al Lago de los Juncos, al riachuelo o vuelve a casa para bañarte.');return;}
   meters.clean=Math.min(100,meters.clean+(homeInside?35:nearLake?70:55));meters.happiness=Math.min(100,meters.happiness+(nearLake?16:12));animateAction('wash');player.setTint(0xb9f2ff);
   if(nearLake){for(let i=0;i<7;i++){const splash=sceneRef.add.circle(player.x+(Math.random()-.5)*48,GROUND_Y-5-Math.random()*22,3+Math.random()*4,0xd9ffff,.9).setDepth(7);sceneRef.tweens.add({targets:splash,y:splash.y-24-Math.random()*20,alpha:0,scale:1.7,duration:450+Math.random()*250,onComplete:()=>splash.destroy()});}}
   sceneRef.time.delayedCall(600,()=>player?.clearTint());toast(nearLake?'🏞️ ¡Chapuzón en el lago! Dino se ha bañado y está limpio.':'🫧 ¡Baño completo! Aseo recuperado.');
 }else if(kind==='play'){
   if(!nearNpc&&!homeInside){toast('🎾 Acércate a Pipo, Luna o Tito para jugar.');return;}
   meters.happiness=Math.min(100,meters.happiness+(homeInside?22:30));meters.energy=Math.max(0,meters.energy-(homeInside?5:8));if(liveSocket?.readyState===1)liveSocket.send(JSON.stringify({type:'emote',action:'dance'}));
   animateAction('play');player.setTint(0xffd5ec);sceneRef.time.delayedCall(500,()=>player?.clearTint());toast(homeInside?'🧸 ¡'+petName+' juega con su juguete en casa!':'🎉 ¡Has jugado con '+nearNpc.name+'!');
 }else if(kind==='sleep'){
   if(isSleeping){wakeUp();return;}if(!homeInside){toast('🏡 Para descansar bien, entra primero en tu casa.');return;}touchDirection=0;autoWalkDirection=0;specialAnim='';player.setVelocity(0,0);player.setFlipX(player.x>BED_SLEEP_X);player.anims.play('dino-walk',true);const room=sceneRef;room.bedWalk=room.tweens.add({targets:player,x:BED_SLEEP_X,duration:520,ease:'Sine.easeInOut',onComplete:()=>{room.bedWalk=null;if(!player?.active||!homeInside)return;player.body?.reset(BED_SLEEP_X,player.y);isSleeping=true;if(player.anims?.exists('dino-sleep'))player.anims.play('dino-sleep',true);$('#rest').textContent='☀️ Despertar';player.setVelocity(0,0);player.setTint(0xb7c9bd);player.setAngle(7);toast('🌙 '+petName+' se acomoda en su cama y se duerme.');saveProgress();}});return;
 }
 updateHud();saveProgress();
}

function broadcastTrick(action, text){
 if(liveSocket?.readyState===1)liveSocket.send(JSON.stringify({type:'emote',action}));
 if(liveSocket?.readyState===1)liveSocket.send(JSON.stringify({type:'chat',text:'🎉 '+petName+': '+text}));
}
function sendLiveEmote(action, extra={}){if(liveSocket?.readyState===1)liveSocket.send(JSON.stringify(Object.assign({type:'emote',action},extra)));}
function challengePlayer(){if(!player||liveSocket?.readyState!==1){toast('🌐 Conéctate a la plaza online para retar a alguien.');return;}if(!Object.keys(peerSprites).length){toast('🦕 Espera a que entre otro jugador en la plaza.');return;}outgoingChallenge=Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,10);sendLiveEmote('challenge',{challengeId:outgoingChallenge});toast('🤝 ¡Reto abierto en la plaza! Cuando alguien lo acepte, jugaréis juntos.');}
function ensureSoccerBallTexture(scene){
 if(scene.textures.exists('soccer-ball'))return;
 const g=scene.make.graphics({x:0,y:0,add:false});
 g.fillStyle(0xfffdf4,1);g.fillCircle(20,20,18);
 g.lineStyle(3,0x173b58,1);g.strokeCircle(20,20,18);
 g.fillStyle(0x183f69,1);g.fillPoints([{x:20,y:9},{x:27,y:14},{x:24,y:22},{x:16,y:22},{x:13,y:14}],true);
 g.fillStyle(0x183f69,1);[[7,9],[32,9],[8,30],[31,31]].forEach(([x,y])=>g.fillCircle(x,y,3.4));
 g.lineStyle(1.5,0x9ba9ad,1);g.strokeCircle(20,20,13);
 g.generateTexture('soccer-ball',40,40);g.destroy();
}
function createVisibleBall(x,y){
 ensureSoccerBallTexture(sceneRef);
 return sceneRef.add.image(x,y,'soccer-ball').setDisplaySize(58,58).setDepth(10000).setScrollFactor(1).setVisible(true).setAlpha(1);
}
function startCoopPlay(friendName){
 if(!player||!sceneRef)return;
 $('#acceptChallenge').hidden=true;pendingChallenge=null;
 const x=player.x,y=player.y-52;
 const ball=createVisibleBall(x+35,y);
 sceneRef.tweens.add({targets:ball,x:x+240,y:y-30,duration:900,ease:'Sine.easeInOut',yoyo:true,onYoyo:()=>{ball.setTint(0xffd65c);},onComplete:()=>{ball.destroy();showPetThought('⚽');toast('🎉 ¡Partido amistoso con '+friendName+'!');sendLiveEmote('goal');}});
 specialAnim='dino-dance';specialAnimUntil=Date.now()+1800;player.anims.play('dino-dance',true);
 sceneRef.tweens.add({targets:player,angle:8,duration:160,yoyo:true,repeat:5,onComplete:()=>player?.setAngle(0)});
 meters.happiness=Math.min(100,meters.happiness+12);meters.energy=Math.max(0,meters.energy-4);updateHud();saveProgress();
}
function socialTrick(kind){
 if(!player||!sceneRef)return;
 if(isSleeping)wakeUp();
 if(actionLock)return;actionLock=true;setTimeout(()=>actionLock=false,700);
 const x=player.x,y=player.y-55,flip=player.flipX?-1:1;
 if(kind==='ball'){
  const nearbyNpc=npcs.find(n=>Math.abs(n.obj.x-player.x)<245);
  if(nearbyNpc){
   const npc=nearbyNpc.obj,nx=npc.x,ny=npc.y-48,npcDir=nx>player.x?1:-1,startX=player.x+npcDir*34,startY=player.y-56;
   player.setFlipX(npcDir<0);npc.setFlipX(npcDir>0);
   const ball=createVisibleBall(startX,startY);
   const reaction=sceneRef.add.text(nx,ny-34,'👀',{fontSize:'30px',stroke:'#ffffff',strokeThickness:4}).setOrigin(.5).setDepth(10002).setScrollFactor(1);sceneRef.tweens.add({targets:reaction,y:ny-72,alpha:0,duration:1150,ease:'Sine.easeOut',onComplete:()=>reaction.destroy()});sceneRef.tweens.add({targets:npc,y:npc.y-34,scaleX:npc.scaleX*1.16,scaleY:npc.scaleY*1.16,angle:npcDir*12,duration:260,yoyo:true,repeat:1,ease:'Back.Out',onComplete:()=>{if(npc?.active)npc.setAngle(0);}});
   sceneRef.tweens.add({targets:ball,x:nx-npcDir*34,y:ny-12,duration:560,ease:'Sine.easeInOut',onComplete:()=>{
    ball.setTint(0xffd45c);npc.setFlipX(player.x<npc.x);showPetThought('⚽');const gotIt=sceneRef.add.text(nx,ny-22,'¡LA TENGO!',{fontSize:'15px',fontStyle:'bold',color:'#ffffff',stroke:'#17445a',strokeThickness:5}).setOrigin(.5).setDepth(10003);sceneRef.tweens.add({targets:gotIt,y:gotIt.y-38,alpha:0,duration:950,onComplete:()=>gotIt.destroy()});
    sceneRef.tweens.add({targets:ball,x:player.x+npcDir*38,y:player.y-68,duration:590,ease:'Sine.easeInOut',onComplete:()=>{
     ball.destroy();showPetThought('⚽');showPetThought('💚');
     toast('⚽ ¡'+nearbyNpc.name+' y '+petName+' se pasan la pelota!');
    }});
   }});
   specialAnim='dino-dance';specialAnimUntil=Date.now()+1500;player.anims.play('dino-dance',true);
   sceneRef.tweens.add({targets:player,angle:flip*9,duration:130,yoyo:true,repeat:3,onComplete:()=>player?.setAngle(0)});
   meters.happiness=Math.min(100,meters.happiness+14);meters.energy=Math.max(0,meters.energy-3);
   toast('⚽ ¡'+petName+' juega a pasarse la pelota con '+nearbyNpc.name+'!');
  }else{
   const ball=createVisibleBall(x+flip*35,y);
   sceneRef.tweens.add({targets:ball,x:x+flip*205,y:y-12,duration:620,ease:'Sine.easeOut',yoyo:true,onYoyo:()=>{ball.setTint(0xffd45c);},onComplete:()=>ball.destroy()});
   sceneRef.tweens.add({targets:player,angle:flip*10,duration:120,yoyo:true,repeat:2,onComplete:()=>player?.setAngle(0)});
   specialAnim='dino-dance';specialAnimUntil=Date.now()+950;player.anims.play('dino-dance',true);
   toast('⚽ '+petName+' lanza la pelota. ¡A jugar!');
  }
  meters.happiness=Math.min(100,meters.happiness+9);meters.energy=Math.max(0,meters.energy-2);
  broadcastTrick('ball','¡Vamos a jugar a la pelota!');
 }else if(kind==='skate'){
  const board=sceneRef.add.container(player.x,player.y+48).setDepth(3.8);
  const shadow=sceneRef.add.ellipse(0,18,90,12,0x1d3c30,.24);const deck=sceneRef.add.rectangle(0,0,76,11,0xd18a3d).setStrokeStyle(2,0x593a24);
  const grip=sceneRef.add.rectangle(0,-2,64,3,0x3c4748);
  const truckA=sceneRef.add.rectangle(-22,7,5,9,0xb7c4c6),truckB=sceneRef.add.rectangle(22,7,5,9,0xb7c4c6);
  const wheelA=sceneRef.add.circle(-25,11,6,0x26343b).setStrokeStyle(2,0x9caeb2),wheelB=sceneRef.add.circle(25,11,6,0x26343b).setStrokeStyle(2,0x9caeb2);
  const hubA=sceneRef.add.circle(-25,11,2,0xe7f0ed),hubB=sceneRef.add.circle(25,11,2,0xe7f0ed);
  const bolts=[-29,29].map(bx=>sceneRef.add.circle(bx,-1,1.5,0xffe6ae));board.add([shadow,deck,grip,truckA,truckB,wheelA,wheelB,hubA,hubB,...bolts]);
  const startX=player.x,startY=player.y,duration=1150,travel=flip*285;
  let boardFollow=true;
  const followBoard=()=>{if(boardFollow&&player?.active){board.setPosition(player.x,player.y+48);board.setRotation(player.angle*.012);}};
  sceneRef.events.on('update',followBoard);
  player.setVelocityX(flip*285);touchDirection=flip;player.setAngle(flip*-8);
  sceneRef.tweens.add({targets:[wheelA,wheelB,hubA,hubB],angle:1440,duration:duration,ease:'Linear'});
  sceneRef.tweens.add({targets:player,angle:flip*5,duration:190,yoyo:true,repeat:2,ease:'Sine.easeInOut'});
  specialAnim='dino-run';specialAnimUntil=Date.now()+duration;
  sceneRef.time.delayedCall(duration,()=>{boardFollow=false;sceneRef.events.off('update',followBoard);board.destroy();touchDirection=0;if(player?.active){player.setVelocityX(0);player.setAngle(0);}});
  meters.happiness=Math.min(100,meters.happiness+10);meters.energy=Math.max(0,meters.energy-5);
  toast('🛹 ¡'+petName+' impulsa el patinete y rueda sobre sus ruedas!');
  broadcastTrick('skate','¡Mirad cómo patino!');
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
const cleanHomeButton=document.createElement('button');cleanHomeButton.id='cleanHome';cleanHomeButton.type='button';cleanHomeButton.textContent='🧹 Limpiar casa';cleanHomeButton.hidden=true;cleanHomeButton.style.display='none';$('#wash').insertAdjacentElement('afterend',cleanHomeButton);cleanHomeButton.addEventListener('click',cleanHouse);
$('#play').addEventListener('click',()=>performAction('play'));
$('#ball').addEventListener('click',()=>socialTrick('ball'));
$('#skate').addEventListener('click',()=>socialTrick('skate'));
$('#joke').addEventListener('click',()=>socialTrick('joke'));
$('#prank').addEventListener('click',()=>socialTrick('prank'));
$('#challenge').addEventListener('click',challengePlayer);
$('#acceptChallenge').addEventListener('click',()=>{if(!pendingChallenge||liveSocket?.readyState!==1){$('#acceptChallenge').hidden=true;return;}const challengeId=pendingChallenge.id;sendLiveEmote('accept',{challengeId});startCoopPlay('tu rival');});

$('#rest').addEventListener('click',()=>performAction('sleep'));
$('#jumpMotion')?.addEventListener('click',queueDinoJump);
$('#visit').addEventListener('click',()=>{if(!player||!sceneRef)return;if(isSleeping)wakeUp();const n=npcs.reduce((a,b)=>Math.abs(a.x-player.x)<Math.abs(b.x-player.x)?a:b);if(Math.abs(n.x-player.x)<115){meters.happiness=Math.min(100,meters.happiness+10);progressDaily('greet');if(liveSocket?.readyState===1)liveSocket.send(JSON.stringify({type:'emote',action:'wave'}));toast('👋 ¡Has saludado a '+n.name+'!');updateHud();saveProgress();return;}touchDirection=n.x>player.x?1:-1;const distance=Math.abs(n.x-player.x)-90;sceneRef.time.delayedCall(Math.min(6500,distance/230*1000),()=>{touchDirection=0;});toast('👣 ¡Acércate a '+n.name+' para saludar!');});
$('#chat').addEventListener('click',()=>openPlazaChat());

let plazaOpen=false,backButtonBound=false;
function syncTelegramBackButton(){
 const back=window.Telegram?.WebApp?.BackButton;
 if(!back)return;
 if(plazaOpen||!$('#socialHub')?.hidden){back.show();}else{back.hide();}
 if(!backButtonBound){back.onClick(handleAppBack);backButtonBound=true;}
}
function openPlazaChat(){
 const hub=$('#socialHub'),overlay=$('#plazaChatOverlay');if(hub)hub.hidden=true;if(!overlay)return;
 plazaOpen=true;overlay.hidden=false;$('#chatLog')?.classList.add('visible');
 if(liveRoom!=='world:dinomundo'||liveSocket?.readyState!==1){connectLive('world:dinomundo');}
 syncTelegramBackButton();setTimeout(()=>$('#liveText')?.focus(),80);
}
function closePlazaChat(){
 const overlay=$('#plazaChatOverlay');if(overlay)overlay.hidden=true;plazaOpen=false;syncTelegramBackButton();
}
function closeSocialHub(){const hub=$('#socialHub');if(hub)hub.hidden=true;syncTelegramBackButton();}
function handleAppBack(){
 if(plazaOpen){closePlazaChat();return;}
 if(!$('#socialHub')?.hidden){closeSocialHub();return;}
 if(homeInside){enterOrLeaveHome();return;}
}
window.addEventListener('keydown',e=>{if(e.key==='Escape'||e.key==='Backspace'&& !/INPUT|TEXTAREA/.test(e.target.tagName)){if(plazaOpen||!$('#socialHub')?.hidden){e.preventDefault();handleAppBack();}}});
window.addEventListener('popstate',()=>{if(plazaOpen||!$('#socialHub')?.hidden){handleAppBack();history.pushState({dinomundo:true},'','#dinomundo');}});
history.pushState({dinomundo:true},'','#dinomundo');

$('#petChat').addEventListener('click',()=>openSocialHub('pet'));
$('#social').addEventListener('click',()=>{openSocialHub('players');syncTelegramBackButton();});
$('#socialClose').addEventListener('click',closeSocialHub);$('#plazaClose').addEventListener('click',closePlazaChat);$('#homeDecorToggle').addEventListener('click',()=>{const panel=$('#homeDecorPanel');if(!panel)return;panel.hidden=false;panel.classList.add('expanded');});$('#homeDecorClose').addEventListener('click',()=>{const panel=$('#homeDecorPanel');if(panel){panel.hidden=true;panel.classList.remove('expanded');}});
document.querySelectorAll('[data-land-home]').forEach(b=>b.addEventListener('click',()=>chooseLandPart('home',b.dataset.landHome)));
document.querySelectorAll('[data-land-decor]').forEach(b=>b.addEventListener('click',()=>chooseLandPart('decor',b.dataset.landDecor)));
document.querySelectorAll('[data-land-water]').forEach(b=>b.addEventListener('click',()=>chooseLandPart('water',b.dataset.landWater)));
$('#enterMyPlot').addEventListener('click',()=>{connectLive('plot:mine');toast('🏡 Entrando en tu parcela privada…');});

document.querySelectorAll('[data-social-tab]').forEach(b=>b.addEventListener('click',()=>{switchSocialTab(b.dataset.socialTab);if(b.dataset.socialTab==='players')loadFriends();if(b.dataset.socialTab==='pet')loadPetChat();}));
document.querySelectorAll('[data-care-request]').forEach(b=>b.addEventListener('click',()=>requestCare(b.dataset.careRequest)));
setInterval(()=>{if(liveSocket?.readyState===1)loadCareRequests();},15000);
$('#petChatSend').addEventListener('click',sendPetChat);
$('#petChatText').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();sendPetChat();}});
$('#openPlazaChat').addEventListener('click',()=>{closeSocialHub();openPlazaChat();});
$('#shareInvite').addEventListener('click',shareDinomundo);
$('#allowVisits').addEventListener('change',saveSocialSettings);
$('#liveSend').addEventListener('click',()=>{const input=$('#liveText'),msg=input.value.trim();if(!msg||liveSocket?.readyState!==1){if(liveSocket?.readyState!==1)toast('🌐 Conectando… espera un momento.');return;}liveSocket.send(JSON.stringify({type:'chat',text:msg}));input.value='';});
$('#liveText').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();$('#liveSend').click();}});
$('#map').addEventListener('click',()=>{if(!player||!sceneRef)return;if(isSleeping)wakeUp();const stops=[4115,6500,9700,12500];const target=stops.find(x=>x>player.x+300)||180;touchDirection=target>player.x?1:-1;sceneRef.time.delayedCall(Math.min(6500,Math.abs(target-player.x)/230*1000),()=>{touchDirection=0;});toast(target===4115?'🗺️ Ruta al riachuelo.':target===6500?'🗺️ Ruta al bosque profundo.':target===9700?'🗺️ Ruta al cañón.':target===12500?'🗺️ Ruta a las grutas.':'🗺️ Regreso al valle.');});

function setCreationLoading(loading){
 document.querySelectorAll('#nameInput,#start,[data-sex],[data-color]').forEach(control=>{control.disabled=loading;});
 const button=$('#start');
 if(button){button.textContent=loading?'☁️ Recuperando tu partida…':'✨ Comenzar aventura';button.setAttribute('aria-busy',String(loading));}
}
function reflectRestoredCreation(){
 $('#nameInput').value=petName;$('#preview').textContent=sex==='macho'?'🦖':'🦕';$('#preview').style.color=color;
 document.querySelectorAll('[data-sex]').forEach(x=>x.classList.toggle('selected',x.dataset.sex===sex));
 document.querySelectorAll('[data-color]').forEach(x=>x.classList.toggle('selected',x.dataset.color===color));
}
function restoreCloudProgress(){
 if(!cloudRestorePending)return;
 setCreationLoading(true);
 let primaryRaw=null;
 boundedCloudCall(done=>{
  cloudGet(CLOUD_SAVE_KEY,(err,value)=>{
   if(!cloudRestorePending)return;
   if(err){done(err);return;}
   primaryRaw=value||null;
   if(value){done(null,value);return;}
   cloudGet('dinomundo-save-v5',done);
  });
 },(err,value)=>{
  try{
   if(err)throw err;
   const remote=decodeSave(value);
   if(remote&&(!localSave||localSave.cloudUnverified||saveTime(remote)>=saveTime(localSave))){
    if(localSave?.cloudUnverified){
     try{localStorage.setItem('dinomundo-save-recovery-v1',JSON.stringify(localSave));}
     catch(error){console.warn('No se pudo conservar la copia local de recuperación',error);}
    }
    restoreSavedState(remote);if(hiddenAt)hiddenAt=Date.now();
    localSave=remote;localProgressLoaded=true;cacheProgress(value);
   }
   verifiedCloudSave=primaryRaw;cloudWriteAllowed=true;
  }catch(error){
   cloudSaveUnverified=true;cloudWriteAllowed=false;console.warn('No se pudo verificar la copia de Telegram',error);
   toast('☁️ No se pudo recuperar el guardado de Telegram. La copia de Telegram no se modificará en esta sesión.');
  }finally{
   reflectRestoredCreation();cloudRestorePending=false;setCreationLoading(false);updateHud();
  }
 });
}
function suspendProgress(){
 if(hiddenAt)return;
 saveProgress();hiddenAt=Date.now();if(sceneRef)sceneRef.jumpBufferedUntil=-Infinity;touchDirection=0;autoWalkDirection=0;autoWalkUntil=0;
}
function resumeProgress(){
 if(hiddenAt){const since=hiddenAt;hiddenAt=0;applyOfflineProgress(since);resumeClock=true;refreshMood();updateHud();if(gameStarted||localProgressLoaded)saveProgress();}
}
window.addEventListener('pagehide',()=>{suspendProgress();try{liveSocket?.close();}catch(_){}});
document.addEventListener('visibilitychange',()=>{if(document.hidden)suspendProgress();else resumeProgress();});
window.addEventListener('pageshow',resumeProgress);
document.querySelectorAll('[data-sex]').forEach(b=>b.addEventListener('click',()=>{if(cloudRestorePending)return;sex=b.dataset.sex;document.querySelectorAll('[data-sex]').forEach(x=>x.classList.toggle('selected',x===b));$('#preview').textContent=sex==='macho'?'🦖':'🦕';saveCreation();}));
document.querySelectorAll('[data-color]').forEach(b=>b.addEventListener('click',()=>{if(cloudRestorePending)return;color=b.dataset.color;document.querySelectorAll('[data-color]').forEach(x=>x.classList.toggle('selected',x===b));$('#preview').style.color=color;saveCreation();}));
$('#preview').textContent=sex==='hembra'?'🦕':'🦖';$('#preview').style.color=color;
restoreCloudProgress();
$('#nameInput').value=petName;$('#nameInput').addEventListener('change',saveCreation);$('#nameInput').addEventListener('input',()=>{if(cloudRestorePending)return;petName=$('#nameInput').value.slice(0,16);saveCreation();});document.querySelectorAll('[data-sex]').forEach(x=>x.classList.toggle('selected',x.dataset.sex===sex));document.querySelectorAll('[data-color]').forEach(x=>x.classList.toggle('selected',x.dataset.color===color));
