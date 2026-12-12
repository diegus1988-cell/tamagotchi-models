const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const s=fs.readFileSync(path.join(__dirname,'../src/game.js'),'utf8');
const range=(a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)+1));
const context=vm.createContext({});
const run=code=>vm.runInContext(code,context);
run(range('const MAP_ROUTE_LEFT','function setMapRoute')+range('function riverRescueX','function socialTrick'));
assert.equal(run("routeDecision(1000,13920,false).direction"),1);
assert.equal(run("routeDecision(13600,105,false).direction"),-1);
assert.equal(run("routeDecision(13901,13920,false).finish"),true);
assert.equal(run("routeDecision(800,13920,true).cancel"),true);
assert.match(run('activeMapZone(4311)'),/Riachuelo/);
assert.match(run('activeMapZone(4340)'),/Bosque/);
assert.match(run('activeMapZone(13920)'),/Grutas/);
assert.equal(run('riverRescueX(4040,3888,1)'),3888);
assert.equal(run('riverRescueX(4190,undefined,-1)'),4350);
for(const [start,target,expected] of [[105,13920,1],[13920,105,-1]]){
 let p=start,elapsed=0,steps=[];
 while(elapsed<50){
  const next=run('routeDecision('+p+','+target+')');
  if(next.finish)break;
  assert.equal(next.direction,expected);
  const speed=Math.min(345,Math.max(85,Math.abs(target-p)*2.5));
  p+=expected*speed*.05;elapsed+=.05;
  const zone=run('activeMapZone('+p+')');if(!steps.includes(zone))steps.push(zone);
 }
 assert(Math.abs(p-target)<32);assert(elapsed>=38&&elapsed<48);
 for(const zone of ['Valle Verde','Lago de los Juncos','Colinas Doradas','Riachuelo','Bosque Antiguo','Cañón Rojo','Grutas Cristalinas'])
  assert(steps.some(z=>z.includes(zone)));
}
assert(s.includes("if(kind==='skate'){toggleScooter();return;}"));
assert(!s.includes("boardFollow=false"));
console.log('✓ La ruta recorre las siete zonas de ida y vuelta; cruces, parada y cancelación previstos.');
const names=run("DINO_DESTINATIONS.map(p=>activeMapZone(p.x)).join('|')").split('|');
assert.equal(new Set(names).size,7);
assert.equal(run("dinoDestination('__proto__')"),null);
assert.equal(run("dinoDestination('river').x"),3910);
assert.match(run("activeMapZone(dinoDestination('river').x+6)"),/Riachuelo/);
assert.equal(run("routeDecision(3916,3910,false,7).finish"),true);
assert.equal(run("routeDecision(3921,3910,false,7).direction"),-1);
const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
assert.match(html,/<button[^>]+id="zone"[^>]+aria-controls="dinoDestinations"/);
console.log('✓ Siete destinos válidos, el río tiene una parada segura y el mapa se abre desde la zona.');
