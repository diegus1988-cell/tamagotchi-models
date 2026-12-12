const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const src=fs.readFileSync(require('node:path').join(__dirname,'../src/game.js'),'utf8');
const range=(start,end)=>src.slice(src.indexOf(start),src.indexOf(end,src.indexOf(start)+1));
const commands=[];let fill;
const gradient={addColorStop(){}};
const ctx=new Proxy({},{
 get(_,p){if (p==='createLinearGradient'||p==='createRadialGradient')return ()=>gradient;
  return (...args)=>commands.push([p,...args,fill]);},
 set(_,p,value){if(p==='fillStyle')fill=value;commands.push([p,String(value)]);return true;}
});
const poses=new Map(),assets=new Set();
const mockScene={
 textures:{createCanvas:(_key,w,h)=>{assert(w<=2048&&h<=2048);return {getContext:()=>ctx,add:n=>assets.add(n),refresh(){}};}},
 anims:{exists:()=>false,create:a=>poses.set(a.key,a),generateFrameNumbers:(_,{start,end})=>Array.from({length:end-start+1},(_,i)=>start+i)}
};
const api=vm.runInNewContext('let color="#f28a27",sex="macho",stage="Bebé";const ageInfo=()=>({stage});'+
 range('function makeDinoTexture','function makeNpcTexture')+range('function dinoMotionPose','function animateAction')+
 '\n({makeDinoTexture,dinoMotionPose,appearance:(next,paint,variant)=>{stage=next;color=paint;sex=variant;}})');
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
assert.equal(pick({lookUp:true}),'dino-look-up');
assert.equal(pick({lookUp:true,vx:150}),'dino-run');
assert.equal(pick({lookUp:true,action:'dino-drink'}),'dino-drink');
assert.equal(pick({grounded:false,vy:-250,hunting:true}),'dino-hunt-jump');
assert.equal(pick({grounded:false,vy:100,hunting:true}),'dino-fall');
for(const [a,b] of [['dino-jump','dino-fall'],['dino-wash','dino-play'],['dino-walk','dino-run'],['dino-land','dino-jump']]){
 assert(poses.get(a).frames.every(i=>!poses.get(b).frames.includes(i)));
}
for(const {frames} of poses.values())assert(frames.every(n=>assets.has(n)));
assert(commands.length>1000);
console.log('✓ Atlas y prioridades: caminar, correr, despegar, caer, aterrizar, bañarse, jugar y dormir.');

const drawSignature=(stage,color,variant='macho')=>{
 commands.length=0;api.appearance(stage,color,variant);api.makeDinoTexture(mockScene);
 const pixels=commands.filter(([kind,x,y])=>kind==='fillRect'&&x<160&&y<144);
 assert(pixels.length>100);return JSON.stringify(pixels);
};
const stages=['Bebé','Joven','Adulto','Anciano'];
assert.equal(new Set(stages.map(stage=>drawSignature(stage,'#f28a27'))).size,4);
assert(drawSignature('Adulto','#69a4ef').includes('#69a4ef'));
assert.notEqual(drawSignature('Adulto','#f28a27'),drawSignature('Adulto','#69a4ef'));
for(const stage of stages)assert.notEqual(drawSignature(stage,'#f28a27','macho'),drawSignature(stage,'#f28a27','hembra'));
commands.length=0;api.makeDinoTexture(null,ctx);
assert(commands.some(([p])=>p==='clearRect'));
assert(commands.filter(([p])=>p==='fillRect').every(([,x,y])=>x<160&&y<144));
console.log('✓ Las cuatro edades tienen sprites distintos; macho y hembra se distinguen con el mismo color; la vista previa usa el sprite.');

const glanceSource=src.slice(src.indexOf('function dinoLookAtButterfly('),src.indexOf('function dinoMotionPose('));
const glance=vm.runInNewContext(glanceSource+'\ndinoLookAtButterfly');
const seen=glance(null,true,100);
assert.equal(seen.until,1150);
assert.equal(glance(seen,true,8000),seen,'no repite la mirada con la misma mariposa siempre delante');
const clear=glance(seen,false,250);
assert.equal(clear.until,0);
assert.equal(glance(clear,true,300),clear,'hay un descanso entre miradas');
assert.equal(glance(clear,true,6300).until,7350);
assert.match(src,/!this\.scooter&&!waterContact&&grounded/);
console.log('✓ Mirada breve hacia la mariposa y el saludo no sustituye al movimiento en patinete.');

const attentionSource=src.slice(src.indexOf('function dinoIdleAttention('),src.indexOf('function dinoLookAtButterfly('));
const attention=vm.runInNewContext(attentionSource+'\ndinoIdleAttention');
assert.equal(attention(null,false,true,100),null);
assert.equal(attention(null,true,false,100),null);
const firstAttention=attention(null,true,true,250);
assert.equal(firstAttention.until,1600);
assert.equal(attention(firstAttention,true,true,6000),firstAttention);
const interrupted=attention(firstAttention,true,false,800);
assert.equal(interrupted.until,0);
assert.equal(attention(interrupted,true,true,900).until,0);
assert.equal(attention(interrupted,false,true,1000),null);
console.log('✓ Dino busca atención una vez por periodo de aburrimiento, sin interrumpir cuidados ni viaje.');
