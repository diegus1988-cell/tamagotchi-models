const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const s=fs.readFileSync(path.join(__dirname,'..','src','game.js'),'utf8');
const range=(a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)+1));
const calls=[];const cam=new Proxy({}, {get:(_,p)=>(...args)=>calls.push([p,...args])});
const scene={scale:{width:375,height:280},cameras:{main:cam}};
const ctx=vm.createContext({scene,player:{x:650,y:390},GROUND_Y:440,WORLD_W:14000});
const run=x=>vm.runInContext(x,ctx);
run(range('const HOME_DOOR_X','function updateShelterButton'));
for(const [w,h] of [[320,190],[390,340],[924,374],[1000,800]]){
 const zoom=run('shelterViewport('+w+','+h+')');assert(zoom*660<w);assert(zoom*310<h);
}
run('fitShelterCamera(scene)');assert(calls.some(([f])=>f==='stopFollow'));assert(calls.some(([f,x,y])=>f==='centerOn'&&x===1600&&y===285));
run('followDinoOutdoors(scene)');assert(calls.some(([f,z])=>f==='setZoom'&&z===375/630));assert(calls.some(([f])=>f==='startFollow'));
assert(calls.some(([f,_target,_round,_x,y])=>f==='startFollow'&&y===0),'jumps must not move the vertical camera');
assert(calls.some(([f,x,y])=>f==='centerOn'&&x===650&&Math.abs(y-(440-280/(375/630)*.075))<.001),'place the trail in a stable lane');
assert(s.includes('.setDepth(DINO_FRONT_DEPTH)'),'the player uses a dedicated foreground layer');
console.log('✓ Casa completa en móvil y escritorio; retorno al zoom y seguimiento del mapa.');
assert.equal(run('homeButtonMode(false,110)'),'return');
assert.equal(run('homeButtonMode(false,1600)'),'enter');
assert.equal(run('homeButtonMode(true,110)'),'exit');
const rug=run("confineRoomFurniture('rug',1900,432)");
assert.ok(rug.x+133<=1930&&rug.y+18<=440);
const lamp=run("confineRoomFurniture('lamp',1280,270)");
assert.ok(lamp.x-42>=1270&&lamp.y-67>=130&&lamp.y+71<=440);
assert.ok(s.includes('placeAtHomeDoor();updateHomeDecorUI();'));
console.log('✓ Casa lleva a la puerta; entrar y salir son acciones separadas y los muebles quedan dentro.');
