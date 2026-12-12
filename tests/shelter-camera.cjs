const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const s=fs.readFileSync(path.join(__dirname,'..','src','game.js'),'utf8');
const range=(a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)+1));
const calls=[];const cam=new Proxy({}, {get:(_,p)=>(...args)=>calls.push([p,...args])});
const scene={scale:{width:375,height:280},cameras:{main:cam}};
const ctx=vm.createContext({scene,player:{x:650,y:390},GROUND_Y:440,WORLD_W:14000});
const run=x=>vm.runInContext(x,ctx);
run(range('function shelterViewport','function enterOrLeaveHome'));
for(const [w,h] of [[320,190],[390,340],[924,374],[1000,800]]){
 const zoom=run('shelterViewport('+w+','+h+')');assert(zoom*660<w);assert(zoom*310<h);
}
run('fitShelterCamera(scene)');assert(calls.some(([f])=>f==='stopFollow'));assert(calls.some(([f,x,y])=>f==='centerOn'&&x===1600&&y===285));
run('followDinoOutdoors(scene)');assert(calls.some(([f,z])=>f==='setZoom'&&z===375/630));assert(calls.some(([f])=>f==='startFollow'));
assert(calls.some(([f,_target,_round,_x,y])=>f==='startFollow'&&y===0),'jumps must not move the vertical camera');
assert(calls.some(([f,x,y])=>f==='centerOn'&&x===650&&Math.abs(y-(440-280/(375/630)*.075))<.001),'place the trail in a stable lane');
assert(s.includes('.setDepth(DINO_FRONT_DEPTH)'),'the player uses a dedicated foreground layer');
console.log('✓ Casa completa en móvil y escritorio; retorno al zoom y seguimiento del mapa.');
