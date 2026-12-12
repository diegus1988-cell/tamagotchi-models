const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const src=fs.readFileSync(require('node:path').join(__dirname,'../src/game.js'),'utf8');
const range=(start,end)=>src.slice(src.indexOf(start),src.indexOf(end,src.indexOf(start)+1));
const commands=[];
const gradient={addColorStop(){}};
const ctx=new Proxy({},{
 get(_,p){if (p==='createLinearGradient'||p==='createRadialGradient')return ()=>gradient;
  return (...args)=>commands.push([p,...args]);},
 set(_,p,value){commands.push([p,String(value)]);return true;}
});
const poses=new Map(),assets=new Set();
const mockScene={
 textures:{createCanvas:(_key,w,h)=>{assert(w<=2048&&h<=2048);return {getContext:()=>ctx,add:n=>assets.add(n),refresh(){}};}},
 anims:{exists:()=>false,create:a=>poses.set(a.key,a),generateFrameNumbers:(_,{start,end})=>Array.from({length:end-start+1},(_,i)=>start+i)}
};
const api=vm.runInNewContext('const color="#f28a27",sex="macho",ageInfo=()=>({stage:"Bebé"});'+
 range('function makeDinoTexture','function makeNpcTexture')+range('function dinoMotionPose','function animateAction')+
 '\n({makeDinoTexture,dinoMotionPose})');
api.makeDinoTexture(mockScene);
const pick=(data={})=>api.dinoMotionPose({sleep:false,bed:false,grounded:true,vy:0,vx:0,landing:false,action:'',mood:'Contento',...data});
assert.equal(pick({sleep:true,grounded:false,action:'dino-wash'}),'dino-sleep');
assert.equal(pick({bed:true,action:'dino-eat'}),'dino-walk');
assert.equal(pick({vx:105}),'dino-walk');
assert.equal(pick({vx:-260}),'dino-run');
assert.equal(pick({grounded:false,vy:-310}),'dino-jump');
assert.equal(pick({grounded:false,vy:200}),'dino-fall');
assert.equal(pick({landing:true,vx:220}),'dino-land');
assert.equal(pick({action:'dino-wash',mood:'Triste'}),'dino-wash');
for(const [a,b] of [['dino-jump','dino-fall'],['dino-wash','dino-play'],['dino-walk','dino-run'],['dino-land','dino-jump']]){
 assert(poses.get(a).frames.every(i=>!poses.get(b).frames.includes(i)));
}
for(const {frames} of poses.values())assert(frames.every(n=>assets.has(n)));
assert(commands.length>1000);
console.log('✓ Atlas y prioridades: caminar, correr, despegar, caer, aterrizar, bañarse, jugar y dormir.');
