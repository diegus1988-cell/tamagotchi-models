const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const s=fs.readFileSync('src/game.js','utf8'),code=s.slice(s.indexOf('const REX_NECK_RIGS'),s.indexOf('function makeDinoTexture('));
const {rigs,pose,retarget}=vm.runInNewContext(code+'\n({rigs:REX_NECK_RIGS,pose:rexHeadPose,retarget:retargetRexHead})');
for(const rig of rigs){
 assert.ok(pose(6,rig).turn>0&&pose(40,rig).dip>pose(36,rig).dip);
 assert.ok(pose(5,rig).turn<0&&pose(58,rig).turn<0);assert.equal(pose(34,rig),null);
}
const W=960,H=1440,{data}= {data:new Uint8ClampedArray(W*H*4)};
for(let i=0;i<60;i++){
 const ox=(i%6)*160,oy=Math.floor(i/6)*144;
 for(const [x,y,red] of [[92,57,195],[113,59,201],[71,124,145],[29,93,106]]){
  const k=((oy+y)*W+ox+x)*4;data[k]=red;data[k+3]=255;
 }
}
const old=new Uint8ClampedArray(data);
const frame=(arr,n)=>Array.from({length:144},(_,r)=>arr.slice(((Math.floor(n/6)*144+r)*W+n%6*160)*4,((Math.floor(n/6)*144+r)*W+(n%6+1)*160)*4));
let updated=false;const ctx={getImageData(){return {data};},putImageData(){updated=true;}};
retarget(ctx,160,144,6,10,0);assert.ok(updated);
assert.notDeepEqual(frame(data,0),frame(old,0));
assert.deepEqual(frame(data,32),frame(old,32),'the sleeping atlas is untouched by gaze retargeting');
assert.deepEqual(frame(data,0).slice(120),frame(old,0).slice(120),'the leg silhouette cannot shift');
assert.deepEqual(frame(data,5).slice(120),frame(old,2).slice(120),'looking upward keeps the original body frame');
console.log('✓ Mirada por contexto, flexión de cabeza y pies sin cambios.');
