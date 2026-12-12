const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const s=fs.readFileSync(path.join(__dirname,'../src/game.js'),'utf8');
const range=(a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)+1));
const context=vm.createContext({});
const run=code=>vm.runInContext(code,context);
run(range('function dinoRainNow','function rainHasWindow')+range('function activitySkyBlock','function fireflyPoint')+
 range('const MAP_ROUTE_LEFT','function setMapRoute')+range('function riverRescueX','function socialTrick'));
assert.equal(run("activeDinoMapTrip({mapRoute:13920}).title"),'Grutas Cristalinas');
assert.equal(run("activeDinoMapTrip({mapRoute:105}).title"),'Valle Verde');
assert.equal(run("activeDinoMapTrip({mapRoute:487,destinationRoute:{x:487,title:'Orilla'}}).target"),487);
assert.equal(run("activeDinoMapTrip({mapRoute:105,dinoPlanMotion:{kind:'bowl'}})"),null);
assert.equal(run("activeDinoMapTrip({mapRoute:900})"),null);
assert.equal(run("mapPassagePercent(225,1000)"),22.5);
assert.equal(run("mapPassagePercent(1125,1000)"),100);
assert.equal(run("mapPassagePercent(-125,1000)"),0);
assert.equal(run(`JSON.stringify(countMapOnlinePets({
 self:{x:1,canWhisper:true},a:{x:6,canWhisper:true},b:{x:6.1,canWhisper:true},
 c:{x:46,canWhisper:true},stale:{x:91,canWhisper:true},inside:{x:1,canWhisper:false},
 bad:{x:222,canWhisper:true}
 },new Map(Object.keys({self:1,a:1,b:1,c:1,inside:1,bad:1}).map(id=>[id,15000]).concat([['stale',1000]])),
 'self',15001,14000))`),'{"lake":2,"forest":1}');
assert.equal(run("publicPeerOnTrail({canWhisper:true,x:36},1000,13000)"),true);
assert.equal(run("publicPeerOnTrail({canWhisper:true,x:36},1000,13001)"),false);
assert.equal(run("publicPeerOnTrail({canWhisper:false,x:36},1000,1500)"),false);
assert.equal(run("publicPeerOnTrail({canWhisper:true,x:NaN},1000,1500)"),false);
assert.equal(run("routeDecision(1000,13920,false).direction"),1);
assert.equal(run("routeDecision(13600,105,false).direction"),-1);
assert.equal(run("routeDecision(13901,13920,false).finish"),true);
assert.equal(run("routeDecision(800,13920,true).cancel"),true);
assert.match(run('activeMapZone(4311)'),/Riachuelo/);
assert.match(run('activeMapZone(4340)'),/Bosque/);
assert.match(run('activeMapZone(13920)'),/Grutas/);
assert.equal(run('riverRescueX(4040,3888,1)'),3888);
assert.equal(run('riverRescueX(4190,undefined,-1)'),4350);
for(const [start,target,expected] of [[105,13920,1],[13920,105,-1]]){
 let p=start,elapsed=0,steps=[];
 while(elapsed<50){
  const next=run('routeDecision('+p+','+target+')');
  if(next.finish)break;
  assert.equal(next.direction,expected);
  const speed=Math.min(345,Math.max(85,Math.abs(target-p)*2.5));
  p+=expected*speed*.05;elapsed+=.05;
  const zone=run('activeMapZone('+p+')');if(!steps.includes(zone))steps.push(zone);
 }
 assert(Math.abs(p-target)<32);assert(elapsed>=38&&elapsed<48);
 for(const zone of ['Valle Verde','Lago de los Juncos','Colinas Doradas','Riachuelo','Bosque Antiguo','Cañón Rojo','Grutas Cristalinas'])
  assert(steps.some(z=>z.includes(zone)));
}
assert(s.includes("if(kind==='skate'){toggleScooter();return;}"));
assert(!s.includes("boardFollow=false"));
console.log('✓ La ruta recorre las siete zonas de ida y vuelta; cruces, parada y cancelación previstos.');
const names=run("DINO_DESTINATIONS.map(p=>activeMapZone(p.x)).join('|')").split('|');
assert.equal(new Set(names).size,7);
assert.equal(run("dinoDestination('__proto__')"),null);
assert.equal(run("dinoDestination('river').x"),3910);
assert.match(run("activeMapZone(dinoDestination('river').x+6)"),/Riachuelo/);
assert.equal(run("routeDecision(3916,3910,false,7).finish"),true);
assert.equal(run("routeDecision(3921,3910,false,7).direction"),-1);
const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
assert.match(html,/<button[^>]+id="zone"[^>]+aria-controls="dinoDestinations"/);
console.log('✓ Siete destinos válidos, el río tiene una parada segura y el mapa se abre desde la zona.');
assert.equal(run("DINO_MAP_GUIDE.length"),5);
assert.equal(run("mapAdventureCount({albumPlaces:{canyon:70}})"),0);
assert.equal(run("mapAdventureCount({albumFossils:70,albumCrystal:'70',albumLunaRace:0,albumFirefly:-1})"),1);
assert.equal(run("mapAdventureCount({albumFossils:70,albumCrystal:71,albumLunaRace:72,albumFirefly:73,albumLakeStone:74})"),5);
assert.equal(run("DINO_MAP_GUIDE[0].x"),487);
assert.notEqual(run("DINO_MAP_GUIDE[0].x"),run("dinoDestination('lake').x"));
run(`
let homeInside=false,plotReturn=false,isSleeping=false,petLife={sick:false},caveMemory=null,fossilDig=null;
const meters={energy:70,hunger:80,thirst:80};
const player={active:true,x:250,body:{blocked:{down:true}}};
const scene={};let canPlay=true,worldSceneLight={isDay:true},localWeather={weather_code:0,wind_speed_10m:6};
function lakeStoneDirection(x){return x>=441&&x<=525;}
function canSkipLakeStone(){return canPlay;}
`);
assert.equal(run("mapGuideState(DINO_MAP_GUIDE[0],scene).key"),'route');
assert.equal(run("player.x=487; mapGuideState(DINO_MAP_GUIDE[0],scene).key"),'play');
assert.equal(run("canPlay=false; mapGuideState(DINO_MAP_GUIDE[0],scene).key"),'wait');
assert.match(run("scene.scooter=true; mapGuideState(DINO_MAP_GUIDE[0],scene).hint"),/patinete/);
assert.match(run("scene.scooter=false; meters.energy=30; mapGuideState(DINO_MAP_GUIDE[0],scene).hint"),/cuidados/);
assert.equal(run("plotReturn=true; mapGuideState(DINO_MAP_GUIDE[0],scene).key"),'wait');
assert.match(html,/id="dinoMapActivities"[^>]+aria-controls="dinoMapGuide"/);
console.log('✓ La guía separa las rutas de actividad y respeta sus condiciones antes de empezar.');
run("plotReturn=false; meters.energy=70; player.x=250; localWeather={weather_code:61,precipitation:.6}");
assert.match(run("mapGuideState(DINO_MAP_GUIDE[0],scene).hint"),/lluvia/);
assert.equal(run("mapGuideState(DINO_MAP_GUIDE[0],scene).key"),'route');
assert.equal(run("player.x=487; mapGuideState(DINO_MAP_GUIDE[0],scene).key"),'wait');
assert.match(run("mapGuideState(DINO_MAP_GUIDE.find(g=>g.key==='crystals'),scene).hint"),/cualquier clima/);
assert.match(run("activitySkyBlock('fireflies',true,localWeather)"),/de noche/);
assert.match(run("activitySkyBlock('hillrace',false,localWeather)"),/de día/);
assert.match(run("activitySkyBlock('fireflies',false,{weather_code:45})"),/niebla/);
assert.match(run("activitySkyBlock('fireflies',false,{wind_gust_10m:32})"),/viento/);
assert.match(run("activitySkyBlock('stones',true,{wind_speed_10m:23})"),/viento/);
assert.equal(run("activitySkyBlock('stones',true,{wind_speed_10m:22.9})"),'');
assert.match(run("activitySkyBlock('stones',null,null)"),/Hora.*sin confirmar/);
assert.match(run("activitySkyBlock('stones',true,null)"),/Clima.*sin confirmar/);
assert.equal(run("activitySkyBlock('crystals',null,null)"),'');
console.log('✓ Los estados de hora, lluvia, viento y niebla coinciden con la lógica que habilita los juegos.');

const part=range('function suspendProgress','function renewPublicWorldPresence');
assert.match(part,/closeCaveMemory\(false\);closeFossilDig\(false\);/);
assert.match(range('function closeFossilDig','function giveFossilHint'),/if\(restoreFocus\).*focus/);
console.log('✓ La excursión de fósiles libera los controles al suspender el juego sin robar el foco.');

const presence=vm.runInNewContext(`
const WORLD_LIVE_REQUEST='world:dinomundo';let liveRoom,liveReplaced,liveSocket,liveSelf,peerSprites,livePeers,liveMapSeen,closes,removed;
const removeRemotePeer=id=>removed.push(id);
`+range('function renewPublicWorldPresence','function resumeProgress')+`
(room,replaced,ready)=>{liveRoom=room;liveReplaced=replaced;liveSelf='me';peerSprites={a:{}};livePeers={a:{}};liveMapSeen=new Map([['a',1]]);closes=[];removed=[];
 liveSocket={readyState:ready,close(...x){closes.push(x);}};renewPublicWorldPresence();
 return JSON.stringify({connected:!!liveSocket,liveSelf,seen:liveMapSeen.size,closes:closes.length,removed});
}`);
assert.equal(presence('world:dinomundo',false,1),'{"connected":false,"liveSelf":null,"seen":0,"closes":1,"removed":["a"]}');
assert.equal(JSON.parse(presence('plot:mine',false,1)).closes,0);
assert.equal(JSON.parse(presence('world:dinomundo',true,1)).closes,0);
assert.equal(JSON.parse(presence('world:dinomundo',false,0)).closes,0);
console.log('✓ Al volver del segundo plano solo se renueva la presencia de una sala pública ya abierta.');

const nearbyRecipients=vm.runInNewContext(`
const WORLD_W=14000,WORLD_LIVE_REQUEST='world:dinomundo',liveRoom=WORLD_LIVE_REQUEST;
const homeInside=false,plotReturn=null,liveSelf='me',player={x:250},liveSocket={readyState:1},performance={now:()=>14000};
const livePeers={me:{uid:'me',x:2,canWhisper:true},fresh:{uid:'fresh',x:2,canWhisper:true},stale:{uid:'stale',x:2,canWhisper:true},
 indoors:{uid:'indoors',x:2,canWhisper:false},far:{uid:'far',x:45,canWhisper:true}};
const liveMapSeen=new Map([['me',14000],['fresh',14000],['stale',1000],['indoors',14000],['far',14000]]);
`+range('function dinoWhisperTargets','function renderWhisperChat')+range('function publicPeerOnTrail','function countMapOnlinePets')+
 range('function activeMapZone','function setMapRoute')+'\ndinoWhisperTargets().map(p=>p.uid).join()');
assert.equal(nearbyRecipients,'fresh');
console.log('✓ El privado solo deja elegir mascotas cercanas con presencia reciente.');

assert.match(html,/id="fossilPartners"[^>]+aria-modal="true"/);
assert.match(s,/p\.uid!==liveSelf&&nearbyCoopFossilPeer\(p.uid\)/);
assert.match(s,/if\(choosingFossilPartner\)renderFossilPartners\(\)/);
console.log('✓ El selector cooperativo se limita a participantes cercanos y se actualiza sin lanzar invitaciones solo.');
