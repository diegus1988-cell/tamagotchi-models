const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync('src/game.js','utf8');
const x=source.slice(source.indexOf('const DINO_PLAN_LABELS'),source.indexOf('const LITTER_X='));
const {pick,read}=vm.runInNewContext(x+'\n({pick:chooseDinoPlan,read:readDinoPlanHistory})');
const now=Date.parse('2026-12-12T23:00:00Z');
const base={now,x:1510,inside:true,dark:true,meters:{energy:44,hunger:80,thirst:80},idle:14500,rain:true,bored:true};
assert.equal(pick(base).kind,'bedtime');
assert.equal(pick({...base,idle:12000}),null);
for(const condition of [{dark:false},{dark:null},{plot:true},{inside:false},{sick:true},
 {meters:{...base.meters,energy:64}},{meters:{...base.meters,hunger:22}},{meters:{...base.meters,thirst:24}}]){
 assert.notEqual(pick({...base,...condition})?.kind,'bedtime');
}
const declined={at:now-5*3600000,types:{bedtime:now-5*3600000,rain:now-5*3600000}};
assert.equal(read(declined,now).types.bedtime,declined.types.bedtime);
assert.equal(read(declined,now).types.rain,undefined);
assert.equal(pick({...base,history:declined}),null);
assert.equal(pick({...base,now:now+18*3600000,history:declined}).kind,'bedtime');
console.log('✓ La rutina se ofrece solo en el refugio, de noche y con sueño, sin insistir tras reabrir.');
