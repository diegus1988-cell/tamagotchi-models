const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const s=fs.readFileSync('src/game.js','utf8');
const x=s.slice(s.indexOf('const DINO_PLAN_LABELS'),s.indexOf('const LITTER_X='));
const {plan:pick,weather,history}=vm.runInNewContext(x+'\n({plan:chooseDinoPlan,weather:dinoShelterWeather,history:readDinoPlanHistory})');
const now=Date.parse('2026-12-12T18:00:00Z'),ok={hunger:80,thirst:80,energy:80}, base={now,x:1800,meters:ok};
assert.equal(weather({weather_code:95},'comfortable',0),true);
assert.equal(weather({precipitation:1},'comfortable',.36),true);
assert.equal(weather({},'cold',0),true);
assert.equal(weather({weather_code:2},'comfortable',0),false);
assert.equal(pick({...base,danger:true,weatherReady:false,bored:true}),null);
assert.equal(pick({...base,danger:true,weatherReady:true,bored:true}).kind,'shelter');
for(const t of [{plot:true},{x:4100},{x:850},{inside:true,danger:false}])assert.equal(pick({...base,danger:true,weatherReady:true,...t}),null);
assert.equal(pick({...base,bored:true,favorite:'ball'}).kind,'ball');
assert.equal(pick({...base,bored:true,favorite:'pet'}).kind,'pet');
assert.equal(pick({...base,bored:true,meters:{...ok,energy:12}}),null);
assert.equal(pick({...base,idle:46000,butterfly:1500}).kind,'butterfly');
assert.equal(pick({...base,idle:46000,butterfly:1500,dark:true}),null);
assert.equal(pick({...base,idle:46000,butterfly:1650,x:1340}).kind,'butterfly');
assert.equal(pick({...base,idle:46000,butterfly:1160,x:1390}),null);
assert.equal(pick({...base,bored:true,history:{at:now-45000}}),null);
assert.equal(pick({...base,bored:true,history:{at:now-150000,types:{ball:now-150000}}}),null);
assert.equal(pick({...base,bored:true,history:{at:now-13*60000,types:{ball:now-13*60000}}}).kind,'play');
assert.equal(history({at:now+1,types:{play:now+1,wat:now-1}},now).at,0);
console.log('✓ La iniciativa cede ante el cuidado, propone planes viables y no repite sin pausa.');

const {find,eligible,label}=vm.runInNewContext(x+'\n({find:findNeighborRematch,eligible:neighborRematchReady,label:dinoPlanLabel})');
const pipo={name:'Pipo',sharedGame:'b1',obj:{active:true,x:345},energy:.72,thirst:.24,hunger:.55,intent:'idle'};
const menta={...pipo,name:'Menta',sharedGame:null,obj:{active:true,x:321}};
assert.equal(find([menta,pipo],325,100).name,'Pipo');
assert.equal(find([menta],325,100),null);
for(const condition of [{noPrankUntil:120},{joinedGame:true},{thirst:.9},{intent:'rest'},{energy:.25},{obj:{active:true,x:523}}]){
 assert.equal(eligible({...pipo,...condition},325,100),false);
}
assert.equal(eligible({...pipo,obj:{active:true,x:535}},510,100),false);
const rematch=find([pipo],325,100);
const invitation={...base,x:325,rematch,idle:8000};
assert.equal(pick(invitation).name,'Pipo');
assert.equal(pick(invitation).mode,'ball');
for(const condition of [{inside:true},{plot:true},{dark:true},{rain:true},{sick:true},{idle:6200},{meters:{...ok,energy:40}},
 {history:{types:{rematch:now-600000}}}]){
 assert.notEqual(pick({...invitation,...condition})?.kind,'rematch');
}
assert.equal(history({types:{rematch:now-600000}},now).types.rematch,now-600000);
assert.equal(label('rematch',rematch).button,'Jugar a la pelota');
assert.equal(label('rematch',{mode:'play'}).button,'Jugar a los saltos');
console.log('✓ Las revanchas usan el juego de cada vecino, respetan sus necesidades y no insisten.');
