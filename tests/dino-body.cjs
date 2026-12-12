const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const s=fs.readFileSync('src/game.js','utf8');
const range=(a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)+1));
const {cue,paint,clips,poses}=vm.runInNewContext(range('const DINO_BODY_FRAMES','function registerDinoFrames')+range('function dinoBodyCue','const dinoCareAnimations')+'\n({cue:dinoBodyCue,paint:paintDinoBodyFrame,clips:DINO_BODY_FRAMES,poses:makeDinoBodyPoses})');
assert.equal(cue({available:true,thermal:'cold'}),'dino-cold');
assert.equal(cue({available:true,thermal:'hot'}),'dino-pant');
assert.equal(cue({available:true,mood:'Triste'}),'dino-sorrow');
assert.equal(cue({available:true,comfortMs:200}),'dino-lean');
assert.equal(cue({available:true,comfortMs:1100}),'dino-soften');
assert.equal(cue({available:true,comfortMs:2500}),null);
for(const gating of [{available:false},{sick:true},{pose:'dino-cry'},{pose:'dino-sick'}])assert.equal(cue({available:true,thermal:'cold',comfortMs:1100,...gating}),null);
const tx=[];
const canvas=new Proxy({}, {get(_,m){return (...args)=>tx.push([m,...args]);}});
Object.entries(clips).forEach(([name,frames])=>frames.forEach((f,i)=>{
 tx.length=0;paint(canvas,{},i,f);
 // Shear and compression occur above an invariant baseline, not to the hitbox.
 const [_,x,y]=tx.find(([cmd])=>cmd==='translate');
 assert.equal(y,Math.floor(i/6)*144+132);assert.equal(x,(i%6)*160+80);
 assert.equal(tx.find(([cmd])=>cmd==='drawImage')[8],160);
}));
const textures=new Map(), anims=new Map();
const make=(key,w,h)=>({getContext:()=>canvas,getSourceImage:()=>({key}),frames:new Set(),add(i){this.frames.add(i)},refresh(){},w,h});
textures.set('dino-coat',make('dino-coat',960,1872));
const scene={textures:{exists:k=>textures.has(k),remove:k=>textures.delete(k),get:k=>textures.get(k),createCanvas(k,w,h){const t=make(k,w,h);textures.set(k,t);return t;}},
anims:{exists:k=>anims.has(k),remove:k=>anims.delete(k),create:v=>anims.set(v.key,v),generateFrameNumbers:(_,r)=>Array.from({length:r.end-r.start+1},(_,i)=>r.start+i)}};
poses(scene,make('dino',960,1872));assert.equal(textures.get('dino-body').frames.size,28);assert.equal(textures.get('dino-body-coat').frames.size,28);
assert.equal(anims.size,6);
assert.equal(anims.get('dino-wake').repeat,0);
assert.equal(anims.get('dino-wake').frames.length,10);
assert.equal(anims.get('dino-wake').frameRate,10);
for(const {frames} of anims.values())assert(frames.every(n=>textures.get('dino-body').frames.has(n)));
console.log('✓ Gestos distintos con prioridades, patas ancladas y manchas alineadas en los 28 fotogramas.');
