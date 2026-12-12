const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const s=fs.readFileSync('src/game.js','utf8');
const body=s.slice(s.indexOf(' updateButterflies(time){'),s.indexOf(' create(){',s.indexOf(' updateButterflies(time){')));
const hud={hunger:40,happiness:40},poses={updates:0,saves:0};
const player={x:237,y:383,active:true,body:{blocked:{down:true}}};let facing=false;
player.setFlipX=x=>{facing=x;};
const makeScene=()=>{const obj={active:true,visible:true,frame:{name:0},setVisible(v){this.visible=v;},setPosition(x,y){this.x=x;this.y=y;},setFrame(f){this.frame.name=f;}};
 return {mapRoute:null,butterflies:[{obj,active:true,baseX:315,baseY:328,phase:0}],createPickupSpark(){},time:{delayedCall(_,fn){this.respawn=fn;}}};};
const ctx={player,meters:hud,homeInside:false,plotReturn:null,isSleeping:false,steeringDirection:()=>1,cursors:null,keys:null,petName:'Dino',toast(){},updateHud(){poses.updates++;},saveProgress(){poses.saves++;}};
const update=vm.runInNewContext('({'+body+'}).updateButterflies',ctx);
const scene=makeScene();
assert.equal(update.call(scene,0),true,'holding an arrow must not block hunting');
assert.equal(scene.butterflies[0].active,true,'show the automatic jump before consuming');
player.x=278;player.y=345;player.body.blocked.down=false;
assert.equal(update.call(scene,90),false);assert.equal(scene.butterflies[0].active,false);assert.equal(hud.hunger,58);assert.equal(hud.happiness,47);
update.call(scene,190);assert.equal(poses.saves,1,'one reward per capture');
scene.time.respawn();assert.equal(scene.butterflies[0].active,true);
player.body.blocked.down=true;
for(const mode of [{scooter:{}},{mapRoute:13920}]){
 const other=Object.assign(makeScene(),mode);assert.equal(update.call(other,500),false);assert.equal(other.butterflies[0].active,true);
}
ctx.plotReturn={room:'plot:mine'};
const privateScene=makeScene();
assert.equal(update.call(privateScene,600),false);
assert.equal(privateScene.butterflies[0].obj.visible,false,'public scenery does not bleed into a private plot');
ctx.plotReturn=null;
assert.equal(facing,false,'hunting never turns the player against held input');
assert.ok(!s.includes('ambientWings'),'the old floating shapes are not rendered');
console.log('✓ Salto de caza, captura con flecha pulsada, premio único y reaparición.');
