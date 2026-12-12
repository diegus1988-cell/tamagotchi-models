const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const s=fs.readFileSync('src/game.js','utf8');
const range=(a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)+1));
const {frame,side,choose}=vm.runInNewContext(range('const DINO_PLAN_LABELS','const LITTER_X=')+'\n({frame:lakeStoneFrame,side:lakeStoneDirection,choose:chooseDinoPlan})');
assert.equal(side(500),1);assert.equal(side(1200),-1);assert.equal(side(850),0);assert.equal(side(1280),0);
for(const [x,dir] of [[450,1],[525,1],[1176,-1],[1260,-1]]){
 assert.equal(frame(x,dir,200,434).inHand,true);
 assert.equal(frame(x,dir,650,434).impacts.length,0);
 assert.equal(frame(x,dir,680,434).impacts.length,1);
 assert.equal(frame(x,dir,1000,434).impacts.length,2);
 const done=frame(x,dir,1250,434);assert.equal(done.impacts.length,3);assert.equal(done.sink,true);
 assert.ok(done.impacts.every(p=>p.x>530&&p.x<1170));
}
const base={x:500,stones:true,idle:9000,meters:{energy:90,hunger:80,thirst:80}};
assert.equal(choose(base).kind,'stones');
for(const condition of [{inside:true},{dark:true},{rain:true},{plot:true},{idle:7600}])assert.notEqual(choose({...base,...condition})?.kind,'stones');
console.log('✓ Las dos orillas lanzan hacia el agua, tres impactos decrecientes y ningún plan nocturno o con lluvia.');
