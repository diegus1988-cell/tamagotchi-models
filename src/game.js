import Phaser from 'https://cdn.jsdelivr.net/npm/phaser@3.90.0/dist/phaser.esm.js';

const $ = (s) => document.querySelector(s);
let sex = 'macho', color = '#69bd70', petName = 'Dino', gameStarted = false;
let sceneRef, player, cursors, keys, apples, npcs = [], score = 0, lastHud = 0;
const meters = { hunger: 82, thirst: 82, clean: 92, energy: 90 };
const WORLD_W = 2800, GROUND_Y = 440;

function hexColor(hex) { return Number.parseInt(hex.replace('#',''),16); }
function makeDinoTexture(scene) {
  const g = scene.make.graphics({x:0,y:0,add:false});
  const body = hexColor(color);
  g.fillStyle(body,1); g.fillEllipse(47,48,62,38); g.fillEllipse(70,25,34,32);
  g.fillTriangle(25,46,2,34,18,57);
  g.fillTriangle(56,15,62,0,69,17);
  g.fillTriangle(70,15,81,3,82,20);
  if(sex==='macho'){g.fillStyle(0xf1c15f,1);g.fillTriangle(52,17,60,0,67,18);}
  else {g.fillStyle(0xf18cae,1);g.fillCircle(83,8,5);}
  g.fillStyle(0xffffff,1);g.fillCircle(78,23,5);
  g.fillStyle(0x243b2c,1);g.fillCircle(80,23,2);
  g.fillStyle(0x345b3e,1);g.fillRoundedRect(31,62,10,14,3);g.fillRoundedRect(58,62,10,14,3);
  g.generateTexture('dino',96,80); g.destroy();
}
function makeAppleTexture(scene){
 const g=scene.make.graphics({x:0,y:0,add:false});g.fillStyle(0x39834b,1);g.fillRect(15,1,4,10);
 g.fillStyle(0xed4b3e,1);g.fillCircle(12,15,10);g.fillCircle(22,15,10);
 g.fillStyle(0xffe6d5,1);g.fillCircle(9,11,2);g.generateTexture('apple',34,30);g.destroy();
}
function makeGround(scene){
 const g=scene.make.graphics({x:0,y:0,add:false});g.fillStyle(0x75b86d,1);g.fillRect(0,0,WORLD_W,80);
 g.fillStyle(0xd1b77c,1);g.fillRect(0,18,WORLD_W,9);g.generateTexture('ground',WORLD_W,80);g.destroy();
}
function makeTree(scene,x,y,s=1){
 const trunk=scene.add.rectangle(x,y-24*s,10*s,42*s,0x79563c);
 const crown=scene.add.circle(x,y-57*s,25*s,0x398552);
 const c2=scene.add.circle(x-15*s,y-47*s,18*s,0x46985b);
 const c3=scene.add.circle(x+15*s,y-47*s,18*s,0x46985b);
 [trunk,crown,c2,c3].forEach(o=>o.setDepth(1));
}
function updateHud(){
 $('#appleCount').textContent=score;
 for(const [k,v] of Object.entries(meters)) $('#'+k).value=Math.round(v);
 $('#quest').textContent=meters.hunger<35?'🍎 ¡Consigue manzanas!':meters.thirst<35?'💧 ¡Busca el riachuelo!':meters.clean<35?'🫧 ¡Date un baño!':'✨ Explora el valle y descubre sus secretos';
 $('#rank').textContent='Nivel '+(1+Math.floor(score/8))+' · '+(score>=16?'Gran explorador':'Explorador');
}
function toast(message){const b=$('#bubble');b.textContent=message;b.style.display='block';clearTimeout(toast.timer);toast.timer=setTimeout(()=>b.style.display='none',2200);}

class ValleyScene extends Phaser.Scene {
 constructor(){super('valley');}
 create(){
  sceneRef=this; this.physics.world.setBounds(0,0,WORLD_W,GROUND_Y+180);
  this.cameras.main.setBounds(0,0,WORLD_W,GROUND_Y+180);
  this.add.rectangle(WORLD_W/2,220,WORLD_W,440,0xa9ddf3).setDepth(-5);
  this.add.circle(2360,70,30,0xfff5c5).setDepth(-4);
  // distant hills
  for(let i=0;i<9;i++){this.add.ellipse(i*360+120,360,470,180,0x8bc68b).setDepth(-3);}
  makeGround(this);
  const ground=this.physics.add.staticImage(WORLD_W/2,GROUND_Y+40,'ground');ground.refreshBody();
  for(let i=0;i<22;i++)makeTree(this,80+i*130,GROUND_Y-5,.75+(i%3)*.12);
  // River: visible water with a shallow bank and a trigger zone.
  this.add.rectangle(1900,GROUND_Y+12,360,90,0x51c6dc).setDepth(0);
  for(let i=0;i<8;i++)this.add.ellipse(1750+i*42,GROUND_Y-5,34,7,0xd7ffff).setDepth(1);
  this.river=this.add.zone(1900,GROUND_Y-22,330,70);this.physics.world.enable(this.river);this.river.body.setAllowGravity(false);this.river.body.setImmovable(true);
  makeDinoTexture(this); makeAppleTexture(this);
  player=this.physics.add.sprite(110,GROUND_Y-40,'dino').setDepth(4);
  player.setCollideWorldBounds(true);player.setBounce(0.02);player.body.setSize(55,58).setOffset(17,12);
  this.physics.add.collider(player,ground);
  this.cameras.main.startFollow(player,true,0.12,0.12);this.cameras.main.setDeadzone(100,50);
  apples=this.physics.add.staticGroup();
  for(let i=0;i<22;i++){const a=apples.create(260+i*105+(i%3)*17,GROUND_Y-64,'apple');a.refreshBody();}
  this.physics.add.overlap(player,apples,(p,a)=>{a.destroy();score++;meters.hunger=Math.min(100,meters.hunger+12);toast('🍎 ¡Manzana conseguida! +12 comida');updateHud();});
  const pals=[['Pipo',560,0xe6a05d],['Luna',1160,0xb68bd8],['Tito',2260,0x68b7d9]];
  pals.forEach(([name,x,c])=>{const npc=this.add.container(x,GROUND_Y-35);npc.add([this.add.ellipse(0,0,42,30,c),this.add.circle(15,-21,14,c),this.add.circle(20,-24,3,0xffffff),this.add.circle(21,-24,1.5,0x243b2c)]);npc.setDepth(3);npc.setSize(55,60);this.physics.world.enable(npc);npc.body.setAllowGravity(false);npc.body.setImmovable(true);npcs.push({name,x,obj:npc,message:name==='Pipo'?'¡Hola! ¿Vienes a jugar?':name==='Luna'?'He visto manzanas cerca del río.':'¡Vamos a chapotear!'});});
  this.physics.add.overlap(player,npcs.map(n=>n.obj),(p,n)=>{});
  cursors=this.input.keyboard.createCursorKeys();keys=this.input.keyboard.addKeys('A,D,SPACE');
  this.input.on('pointerdown',(pointer)=>{if(pointer.y<this.scale.height-100)return; if(pointer.x<this.scale.width*.36)player.setVelocityX(-230);else if(pointer.x>this.scale.width*.64)player.setVelocityX(230);});
  this.input.on('pointerup',()=>player.setVelocityX(0));
  this.events.on('update',this.update,this);
 }
 update(time,delta){
  if(!player)return;
  const left=cursors.left.isDown||keys.A.isDown,right=cursors.right.isDown||keys.D.isDown;
  if(left){player.setVelocityX(-230);player.setFlipX(true);}else if(right){player.setVelocityX(230);player.setFlipX(false);}else{player.setVelocityX(0);}
  if((cursors.up.isDown||cursors.space.isDown||keys.SPACE.isDown)&&player.body.blocked.down)player.setVelocityY(-520);
  if(Math.abs(player.body.velocity.x)>10){player.rotation=Math.sin(time/85)*.035;player.setScale(1,1+Math.sin(time/90)*.025);}else{player.rotation=0;player.setScale(1);}
  if(this.physics.overlap(player,this.river)){meters.thirst=Math.min(100,meters.thirst+.012*delta);meters.clean=Math.min(100,meters.clean+.018*delta);}
  if(time-lastHud>1000){meters.hunger=Math.max(0,meters.hunger-.16);meters.thirst=Math.max(0,meters.thirst-.2);meters.clean=Math.max(0,meters.clean-.04);meters.energy=Math.max(0,meters.energy-(Math.abs(player.body.velocity.x)>20?.12:.025));updateHud();lastHud=time;}
  const near=npcs.find(n=>Math.abs(n.x-player.x)<90);
  $('#zone').textContent=player.x>1700&&player.x<2200?'💧 Riachuelo':player.x>2200?'🌲 Claro del bosque':'🌳 Valle Verde';
  this.nearNpc=near;
 }
}
const config={type:Phaser.AUTO,parent:'scene',width:720,height:460,backgroundColor:'#a9ddf3',physics:{default:'arcade',arcade:{gravity:{y:1250},debug:false}},scale:{mode:Phaser.Scale.RESIZE,autoCenter:Phaser.Scale.CENTER_BOTH},render:{antialias:true,pixelArt:false},scene:[ValleyScene]};

function bindDirection(id,direction){
 const button=$('#'+id);
 const down=e=>{e.preventDefault();if(player){player.setVelocityX(direction*230);player.setFlipX(direction<0);}};
 const up=()=>{if(player)player.setVelocityX(0);};
 button.addEventListener('pointerdown',down);
 ['pointerup','pointercancel','lostpointercapture'].forEach(event=>button.addEventListener(event,up));
}
bindDirection('left',-1);bindDirection('right',1);

function startGame(){
 if(gameStarted)return;gameStarted=true;petName=$('#nameInput').value.trim().slice(0,16)||'Dino';$('#petTitle').textContent=petName;
 $('#creation').hidden=true;$('#game').hidden=false;
 const webApp=window.Telegram?.WebApp;if(webApp){webApp.ready();webApp.expand();}
 new Phaser.Game(config);updateHud();
}
$('#start').addEventListener('click',startGame);
$('#jump').addEventListener('click',()=>{if(player?.body.blocked.down)player.setVelocityY(-520);});
$('#act').addEventListener('click',()=>{
 if(!player||!sceneRef)return;
 const x=player.x;
 if(x>1730&&x<2070){meters.thirst=Math.min(100,meters.thirst+25);meters.clean=Math.min(100,meters.clean+15);toast('💧 ¡Has bebido y chapoteado!');updateHud();return;}
 const n=npcs.find(p=>Math.abs(p.x-x)<110);toast(n?n.message:'🔎 Explora el valle y recoge manzanas.');
});
$('#visit').addEventListener('click',()=>{if(!player||!sceneRef)return;const n=npcs.reduce((a,b)=>Math.abs(a.x-player.x)<Math.abs(b.x-player.x)?a:b);player.setX(n.x-70);toast('👋 ¡Has ido a saludar a '+n.name+'!');});
$('#chat').addEventListener('click',()=>{if(!player)return;const n=npcs.find(p=>Math.abs(p.x-player.x)<115);toast(n?n.message:'💬 Acércate a otro dinosaurio para hablar.');});
$('#map').addEventListener('click',()=>{if(!player||!sceneRef)return;player.setX(player.x<1400?1850:180);toast(player.x>1000?'💧 ¡Vamos al riachuelo!':'🌳 ¡De vuelta al valle!');});
$('#rename').addEventListener('click',()=>{const v=prompt('¿Cómo quieres llamar a tu dinosaurio?',petName);if(v?.trim()){petName=v.trim().slice(0,16);$('#petTitle').textContent=petName;toast('💚 ¡Hola, '+petName+'!');}});
document.querySelectorAll('[data-sex]').forEach(b=>b.addEventListener('click',()=>{sex=b.dataset.sex;document.querySelectorAll('[data-sex]').forEach(x=>x.classList.toggle('selected',x===b));$('#preview').textContent=sex==='macho'?'🦖':'🦕';}));
document.querySelectorAll('[data-color]').forEach(b=>b.addEventListener('click',()=>{color=b.dataset.color;document.querySelectorAll('[data-color]').forEach(x=>x.classList.toggle('selected',x===b));$('#preview').style.color=color;}));
$('#preview').textContent='🦖';$('#preview').style.color=color;
