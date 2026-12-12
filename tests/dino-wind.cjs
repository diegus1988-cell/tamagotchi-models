const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const s=fs.readFileSync('src/game.js','utf8');
const range=(a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)+1));
const wind=vm.runInNewContext(range('function windAlongTrail','function mountGroundTufts')+'\nwindAlongTrail');
assert.equal(wind(null,1200,0),0);
assert.equal(wind({wind_speed_10m:5},1200,300),0);
for(let t=0;t<5000;t+=100){
 assert.ok(wind({wind_speed_10m:48,wind_gust_10m:64,wind_direction_10m:270},t,300)>.5);
 assert.ok(wind({wind_speed_10m:48,wind_gust_10m:64,wind_direction_10m:90},t,300)<-.5);
 assert.ok(Math.abs(wind({wind_speed_10m:48,wind_gust_10m:64,wind_direction_10m:0},t,300))<.32);
}
assert.ok(Math.abs(wind({wind_speed_10m:65,wind_gust_10m:77},2000,525))<=1);
const trees=range('function makeTree','function makeBush');
assert.match(trees,/image\(x,y,key\+'-trunk'\)/);
assert.match(trees,/image\(x,y-76\*s,key\+'-crown'\)/);
assert.match(trees,/windFoliage\?\?=\[\]\)\.push\(\{obj:crown/);
console.log('✓ La dirección y la fuerza del viento mueven la copa; el tronco tiene un anclaje separado.');
