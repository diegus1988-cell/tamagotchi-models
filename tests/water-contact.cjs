const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const s=fs.readFileSync('src/game.js','utf8');
const range=(a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)));
const events=[];
const scene={},player={x:4100,body:{bottom:440,blocked:{down:false},velocity:{x:140,y:18}}};
const run=vm.runInNewContext(range('const WORLD_W =','// The atlas aligns')+range('function updateRiverFootstep','function makeDinoDust')+
 '({riverFootContact,updateRiverFootstep,lakeFootContact,updateLakeFootstep})',{homeInside:false,isSleeping:false,makeRiverSplash:(_,x,kind,vy,vx)=>events.push({x,kind,vy,vx})});
assert.equal(run.riverFootContact(3900,448,true),'');
assert.equal(run.lakeFootContact(850,440),true);
assert.equal(run.lakeFootContact(850,425),false);
assert.equal(run.lakeFootContact(512,440),false);

assert.equal(run.riverFootContact(4100,439,false),'');
assert.equal(run.riverFootContact(4100,433,true),'wet-stone');
assert.equal(run.riverFootContact(4100,449,false),'water');
run.updateRiverFootstep(scene,player,100);assert.equal(events.length,0);
player.body.bottom=449;run.updateRiverFootstep(scene,player,120);assert.equal(events[0].kind,'water');
run.updateRiverFootstep(scene,player,170);assert.equal(events.length,1);
player.x=4390;run.updateRiverFootstep(scene,player,405);assert.equal(events.length,1);
assert.equal(scene.riverContactKind,'');
player.x=850;player.body.bottom=440;run.updateLakeFootstep(scene,player,450);
assert.equal(events[1].kind,'lake-shallows');
player.x=1190;run.updateLakeFootstep(scene,player,800);
assert.equal(scene.lakeWasWading,false);assert.equal(events.length,2);

console.log('✓ La espuma nace en el contacto, no en el aire ni en suelo seco.');
