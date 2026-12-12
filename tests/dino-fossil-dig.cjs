const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const s=fs.readFileSync(path.join(__dirname,'../src/game.js'),'utf8');
const range=(a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)+1));
const {make,brush,near}=vm.runInNewContext(range('const FOSSIL_SHAPES','function canSearchFossils')+'\n({make:makeFossilDig,brush:brushFossil,near:insideFossilSite})');
const a=make(()=>0),b=make(()=>.99);
assert.equal(a.length,6);assert.equal(a.filter(t=>t.kind).length,3);
assert.notEqual(a.map(t=>t.kind).join(','),b.map(t=>t.kind).join(','));
assert.equal(near(9540),true);assert.equal(near(9230),false);
assert.equal(brush(a,99).changed,false);
const found=[];let wins=0;
for(let i=0;i<a.length;i++){
 const one=brush(a,i);if(!one.changed)continue;
 assert.equal(one.kind,null);assert.equal(one.brushed,1);
 const two=brush(a,i);if(two.kind)found.push(two.kind);if(two.done)wins++;
 assert.equal(brush(a,i).changed,false);
}
assert.equal(wins,1);assert.deepEqual(found.sort(),['concha','helecho','huella']);
assert.equal(brush(a,5).changed,false);
assert.match(s,/if\(showPlaces&&a\.albumFossils\)/);
console.log('✓ Seis piedras, dos cepillados, tres fósiles distintos, cierre de partida tras el último y recuerdo privado.');
