const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const src = fs.readFileSync(require('node:path').join(__dirname, '../src/game.js'), 'utf8');
const readKey = 'dinomundo-save-v5', cloudKey = 'dinomundo-save-v6';
const t0 = 1797079000000;
const save = (score, savedAt = t0 - 300000) => ({
  name: 'Dino QA', bornAt: t0 - 86400000, score, meters: { energy: 65 },
  isSleeping: true, homeInside: true, lastActivity: 'sleep', homeReturnX: 800, worldX: 800, savedAt
});
function boot({ local, cloud, delayed = false, unsupported = false, available = true } = {}) {
  const localData = new Map(), remote = new Map(), pending = [], timers = new Map();
  if (local) localData.set(readKey, JSON.stringify(local));
  if (cloud) remote.set(cloudKey, JSON.stringify(cloud));
  let g = 0, writes = 0, timer = 0;
  const nodes = new Map();
  const element = () => ({ textContent: '', style: {}, dataset: {}, listeners: {},
    addEventListener(type, cb) { this.listeners[type] = cb; }, insertAdjacentElement() {},
    setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} } });
  const el = key => { if (!nodes.has(key)) nodes.set(key, element()); return nodes.get(key); };
  const dom = { querySelector: el, querySelectorAll: key => key.startsWith('#nameInput,') ? ['#nameInput', '#start', '#blue'].map(el) : [],
    createElement: element, addEventListener() {} };
  const sprite = { x: 0, y: 0, active: true, anims: { play() {}, exists() {return true;} },
    body: { setAllowGravity() {}, setVelocity() {}, reset(x,y) {sprite.x=x;sprite.y=y;} },
    setDepth() {return this;}, setScale() {return this;}, setPosition(x,y) {this.x=x;this.y=y;return this;},
    setVelocity() {}, clearTint() {}, setFlipX() {}, setTint() {}, setAngle() {} };
  const cloudApi = {
    getItem(k, cb) {
      if (unsupported) throw Error('WebAppMethodUnsupported');
      const read = () => cb(null, remote.get(k) || null);
      if (delayed && k === cloudKey) pending.push(read); else read();
    },
    setItem(k, value, cb) { if (unsupported) throw Error('WebAppMethodUnsupported'); writes++; remote.set(k,value); cb(null,true); }
  };
  const app = { CloudStorage: cloudApi, isVersionAtLeast: () => available, ready() {}, expand() {} };
  const context = vm.createContext({
    console: { warn() {}, error() {} },
    Date: class extends Date { static now() { return t0; } },
    history:{pushState(){}},setInterval(){},requestAnimationFrame(cb){cb();},setTimeout(cb) { timers.set(++timer,cb);return timer; },
    clearTimeout(id) {timers.delete(id);}, document: dom,
    localStorage: {getItem: k=>localData.get(k)||null,setItem:(k,v)=>localData.set(k,v)},
    window: { addEventListener() {}, Telegram:{WebApp:app}, Phaser:{ Scene:class {}, Scale:{}, Game:class {constructor(){g++;}} } },
    sprite, scene: { physics:{add:{sprite(x,y){return sprite.setPosition(x,y)}}},cameras:{main:{setBounds(){}}} }
  });
  const run = script => vm.runInContext(script,context);
  // Stub HUD updates, not the game logic or event registration.
  run(src.replace(/function updateHud\(\)\s*\{/, 'function updateHud(){return;'));
  return {run,el,localData,remote,pending,timers,writes:()=>writes,games:()=>g,sprite};
}
(async () => {
  const older=save(11), newer=save(58,t0-3000);
  newer.nm={Pipo:'b1',Luna:'p3',Otro:'p9'};
  const a=boot({local:older,cloud:newer});
  assert.equal(a.run('score'),58); assert.equal(a.writes(),0);
  await a.run('startGame()');
  assert.equal(JSON.parse(a.remote.get(cloudKey)).score,58);
  assert.deepEqual(JSON.parse(a.remote.get(cloudKey)).nm,{Pipo:'b1',Luna:'p3'});
  console.log('✓ La copia más reciente gana sin escribir en la nube al abrir');

  const b=boot({cloud:older,delayed:true});
  assert.equal(b.el('#nameInput').disabled,true);assert.equal(b.el('#start').disabled,true);
  b.el('#nameInput').value='Edición durante la espera';b.el('#nameInput').listeners.input();
  assert.equal(b.writes(),0);assert.equal(b.run('petName'),'Dino');
  b.pending.shift()();
  assert.equal(b.el('#nameInput').disabled,false);assert.equal(b.run('petName'),'Dino QA');assert.equal(b.run('isSleeping'),true);
  assert.equal(b.run('homeReturnX'),800);assert(b.run('meters.energy')>=67);
  const sceneInit=src.split('\n').find(l=>l.includes('lastAgeStage=ageInfo().stage;player=this.physics.add.sprite'));
  b.run('(function(){'+sceneInit+'}).call(scene)');
  assert.equal(b.sprite.x,1780);
  b.run("sceneRef={};performAction('sleep');");
  assert.equal(b.run('isSleeping'),false);assert.equal(JSON.parse(b.localData.get(readKey)).lastActivity,'awake');
  console.log('✓ Restauración lenta protegida; Dino vuelve a la cama y se puede despertar');

  const noClient=boot({unsupported:true,available:false});
  await noClient.run('startGame()');assert.equal(noClient.games(),1);
  const throwingClient=boot({unsupported:true});
  await throwingClient.run('startGame()');assert.equal(throwingClient.games(),1);
  console.log('✓ Arranque con CloudStorage ausente o incompatible');

  const conflict=boot({cloud:older});
  conflict.remote.set(cloudKey,JSON.stringify(newer));
  conflict.run('score=13; saveProgress()');
  assert.equal(conflict.writes(),0);assert.equal(JSON.parse(conflict.remote.get(cloudKey)).score,58);
  const provisional=JSON.parse(conflict.localData.get(readKey));assert.equal(provisional.cloudUnverified,true);
  const recovered=boot({cloud:newer,local:{...provisional,savedAt:t0+1000}});
  assert.equal(recovered.run('score'),58);assert.equal(JSON.parse(recovered.localData.get('dinomundo-save-recovery-v1')).score,13);
  console.log('✓ Si otro dispositivo avanza, la copia local no pisa la nube y se conserva aparte');

  const slow=boot({cloud:newer,delayed:true});
  for(const cb of [...slow.timers.values()])cb();
  await slow.run('startGame()');assert.equal(slow.games(),1);
  slow.pending.shift()();
  assert.equal(slow.writes(),0);assert.equal(JSON.parse(slow.remote.get(cloudKey)).score,58);
  assert(JSON.parse(slow.localData.get(readKey)).cloudUnverified);
  console.log('✓ Si la lectura agota la espera, se puede jugar sin borrar la copia de Telegram');
})().catch(err=>{console.error(err);process.exitCode=1;});
