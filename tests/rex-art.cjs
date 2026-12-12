const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.join(__dirname,'..'),s=fs.readFileSync(path.join(root,'src/game.js'),'utf8');
const range=(a,b)=>s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)+1));
const body=range('const REX_ART_URL','function makeLegacyDinoTexture');
const awaiting=[];let source=null;
class Img{
 constructor(){this.naturalWidth=960;this.naturalHeight=1440;}
 set src(url){source=url;awaiting.push(this);}
}
const calls=[];let painted;
const ctx={
 drawImage(...args){calls.push(args);},clearRect(){},save(){},restore(){},beginPath(){},rect(){},clip(){},
 getImageData(){return {data:new Uint8ClampedArray([228,136,68,255,255,243,216,255,12,23,34,0])};},
 putImageData(data){painted=data.data;}
};
const scene={textures:{createCanvas:()=>({getContext:()=>ctx})}};
const context=vm.createContext({Image:Img,setTimeout(){return 1},clearTimeout(){},scene,ctx});
const run=x=>vm.runInContext(x,context);
run("let sex='hembra',color='#6fa9ed',ageInfo=()=>({stage:'Anciano',scale:1.22});let registers=0;function registerDinoFrames(){registers++} "+body);
(async()=>{
 const p=run('requestRexArt()');
 assert(source.endsWith('/rex-3-hembra.webp'));assert.equal(awaiting[0].crossOrigin,'anonymous');
 awaiting[0].onload();assert.equal(await p,awaiting[0]);
 assert.equal(await run('requestRexArt()'),awaiting[0]);assert.equal(awaiting.length,1);
 run('makeDinoTexture(null,ctx)');assert.equal(calls[0].length,9);assert(painted[2]>painted[0]);
 assert.deepEqual(Array.from(painted.slice(4,8)),[255,243,216,255]);
 calls.length=0;run('makeDinoTexture(scene)');
 assert.equal(run('registers'),1);assert.equal(calls.length,17);
 for(const args of calls.slice(1,5)){
  const scale=args[8]/144;const y=args[6];const sy=args[2];
  assert(Math.abs(y-sy+132*scale-75)<.00001);
  assert(138*scale*1.22*1.05<=142.01);
 }
 const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
 const world=html.slice(html.indexOf('<section class="world">'),html.indexOf('</section>',html.indexOf('<section class="world">')));
 assert(world.includes('id="zone"'));
 for(const key of ['quest','bubble','daily','liveFeed','homeDecorToggle'])assert(!world.includes('id="'+key+'"'));
 assert(!s.includes("this.add.text(0,-27,'Agua'"));
 console.log('✓ Atlas correcto por edad y sexo, tinte selectivo, encaje en cama y mapa sin rótulos.');
})().catch(err=>{console.error(err);process.exitCode=1;});
