const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const s=fs.readFileSync(path.join(__dirname,'../src/game.js'),'utf8');
const range=(a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)+1));
const gradient={addColorStop(p){assert(p>=0&&p<=1);}};
const ctx=new Proxy({createLinearGradient:()=>gradient,createRadialGradient:()=>gradient},{
 get:(o,k)=>k in o?o[k]:(...a)=>{if(k==='ellipse'){assert(a[2]>=0&&a[3]>=0);}}
});
const keys=new Set(),tiles=[],scenes=[];
const method={setDepth(){return this;},setOrigin(){return this;},setScrollFactor(){return this;}};
const scene={
 textures:{get(k){assert(keys.has(k));return {getSourceImage(){return {};}};},createCanvas(k,w,h){assert(w<=1024&&h<=1024&&!keys.has(k));keys.add(k);return {getContext:()=>ctx,refresh(){}};}},
 add:{image(x,y,k){assert(keys.has(k));scenes.push([x,y,k]);return method;},tileSprite(x,y,w,h,k){assert(keys.has(k)&&w<=1500);tiles.push([x-w/2,x+w/2]);return method;}}
};
vm.runInNewContext('const WORLD_W=14000,GROUND_Y=440;'+range('function paintDinoWorld','function makeWorldTextures')+
 'paintDinoWorld(scene);mountDinoParallax(scene);mountDinoTerrain(scene,0,3920);mountDinoTerrain(scene,4310,14000);',{scene});
assert.equal(keys.size,46);assert(scenes.length<38);
for(let i=0;i<3;i++){assert(keys.has('dm-tree-'+i+'-trunk'));assert(keys.has('dm-tree-'+i+'-crown'));}
assert.equal(tiles.reduce((v,[a,b])=>v+b-a,0),27220);
assert(!tiles.some(([a,b])=>b>3920&&a<4310));
assert(s.includes('setSize(55,58).setOffset(52,74)'));
assert(s.includes('room.add([this.roomWall,this.roomFloor])')&&s.includes('dm-cottage'));
console.log('✓ 46 texturas reutilizables, cinco biomas y parallax; el hueco del río permanece libre.');

assert(!s.includes("'dm-room-mask'")&&s.includes("'dm-overlook'")&&!s.includes('13650,GROUND_Y-35'));

assert(keys.has('dm-litter')&&keys.has('dm-litter-poop'));
