const Phaser = window.Phaser;

const $ = (s) => document.querySelector(s);
let sex = 'macho', color = '#69bd70', petName = 'Dino', gameStarted = false;
let sceneRef, player, cursors, keys, apples, npcs = [], score = 0, lastHud = 0, lastBlink = 0, lastSave = 0, isSleeping = false, touchDirection = 0, lastAgeStage = '', bornAt = Date.now();
const SAVE_KEY='dinomundo-save-v4';
const meters = { hunger: 82, thirst: 82, clean: 92, energy: 90, happiness: 88 };
let inventory=0, actionLock=false;
function loadProgress(){try{const s=JSON.parse(localStorage.getItem(SAVE_KEY)||'null');if(!s)return;score=Math.max(0,Number(s.score)||0);inventory=Math.max(0,Number(s.inventory)||0);bornAt=Number(s.bornAt)||Date.now();for(const k of Object.keys(meters))meters[k]=Math.max(0,Math.min(100,Number(s.meters?.[k]??meters[k])));if(s.name)petName=String(s.name).slice(0,16);if(s.sex==='hembra'||s.sex==='macho')sex=s.sex;if(/^#[0-9a-f]{6}$/i.test(s.color||''))color=s.color;}catch(e){console.warn('No se pudo cargar el progreso',e);}}
function saveProgress(){try{localStorage.setItem(SAVE_KEY,JSON.stringify({version:4,name:petName,sex,color,score,inventory,bornAt,meters,savedAt:Date.now()}));}catch(e){console.warn('No se pudo guardar el progreso',e);}}
function ageInfo(){const days=Math.floor(Math.max(0,Date.now()-bornAt)/86400000);return {days,stage:days<3?'Bebé':days<10?'Joven':'Adulto',scale:days<3?1:days<10?1.12:1.24};}
loadProgress();
const WORLD_W = 2800, GROUND_Y = 440;

function hexColor(hex) { return Number.parseInt(hex.replace('#',''),16); }
function makeDinoTexture(scene) {
  const fw=128, fh=112, cols=6, rows=4;
  const sheet=scene.textures.createCanvas('dino',fw*cols,fh*rows);
  const ctx=sheet.getContext();
  const base=color;
  const rgb=parseInt(base.slice(1),16);
  const r=(rgb>>16)&255,g=(rgb>>8)&255,b=rgb&255;
  const light='rgb('+Math.min(255,r+48)+','+Math.min(255,g+48)+','+Math.min(255,b+48)+')';
  const dark='rgb('+Math.max(0,r-55)+','+Math.max(0,g-55)+','+Math.max(0,b-55)+')';
  const ink='#294536';
  function drawFrame(index,pose,step,blink){
    const x=(index%cols)*fw,y=Math.floor(index/cols)*fh;
    ctx.save();ctx.translate(x,y);
    const bob=pose==='run'?Math.sin(step*Math.PI/3)*3:pose==='idle'?Math.sin(step*Math.PI/2)*1.5:0;
    ctx.translate(0,bob);
    // tail behind the body
    ctx.lineCap='round';ctx.lineJoin='round';
    ctx.strokeStyle=dark;ctx.lineWidth=17;
    ctx.beginPath();ctx.moveTo(48,66);ctx.quadraticCurveTo(22,67,10,49+(pose==='run'?Math.sin(step)*5:0));ctx.stroke();
    ctx.strokeStyle=base;ctx.lineWidth=12;
    ctx.beginPath();ctx.moveTo(48,65);ctx.quadraticCurveTo(23,66,11,49+(pose==='run'?Math.sin(step)*5:0));ctx.stroke();
    // legs with alternating stride
    const stride=pose==='run'?Math.sin(step*Math.PI/3)*11:pose==='jump'?-7:0;
    ctx.fillStyle=dark;
    ctx.beginPath();ctx.roundRect(45,72+stride,16,29,6);ctx.roundRect(76,72-stride,16,29,6);ctx.fill();
    ctx.fillStyle=base;
    ctx.beginPath();ctx.roundRect(47,70+stride,12,27,5);ctx.roundRect(78,70-stride,12,27,5);ctx.fill();
    ctx.fillStyle=dark;ctx.beginPath();ctx.ellipse(55,98+stride,13,5,0,0,Math.PI*2);ctx.ellipse(86,98-stride,13,5,0,0,Math.PI*2);ctx.fill();
    // body, belly and neck
    ctx.fillStyle=dark;ctx.beginPath();ctx.ellipse(67,66,34,25,0,0,Math.PI*2);ctx.fill();
    ctx.fillStyle=base;ctx.beginPath();ctx.ellipse(67,62,33,24,0,0,Math.PI*2);ctx.fill();
    ctx.fillStyle=light;ctx.beginPath();ctx.ellipse(74,70,19,13,0,0,Math.PI*2);ctx.fill();
    ctx.fillStyle=base;ctx.beginPath();ctx.moveTo(75,58);ctx.quadraticCurveTo(80,34,83,28);ctx.lineTo(102,31);ctx.quadraticCurveTo(93,52,94,66);ctx.closePath();ctx.fill();
    // head and muzzle
    ctx.fillStyle=dark;ctx.beginPath();ctx.ellipse(91,30,25,19,-.08,0,Math.PI*2);ctx.fill();
    ctx.fillStyle=base;ctx.beginPath();ctx.ellipse(91,27,24,18,-.08,0,Math.PI*2);ctx.fill();
    ctx.fillStyle=light;ctx.beginPath();ctx.ellipse(106,34,14,8,.12,0,Math.PI*2);ctx.fill();
    // sex-specific silhouette: male has pronounced swept horns/spines; female has rounded crest and flank markings
    if(sex==='macho'){
      ctx.fillStyle=dark;ctx.beginPath();ctx.moveTo(69,18);ctx.lineTo(76,2);ctx.lineTo(83,20);ctx.lineTo(91,1);ctx.lineTo(98,20);ctx.closePath();ctx.fill();
      ctx.fillStyle=light;ctx.beginPath();ctx.moveTo(76,17);ctx.lineTo(80,7);ctx.lineTo(84,19);ctx.lineTo(91,7);ctx.lineTo(95,20);ctx.closePath();ctx.fill();
    } else {
      ctx.fillStyle=dark;ctx.beginPath();ctx.ellipse(81,11,12,6,-.2,0,Math.PI*2);ctx.fill();
      ctx.fillStyle=light;ctx.beginPath();ctx.ellipse(81,9,10,4,-.2,0,Math.PI*2);ctx.fill();
      ctx.fillStyle='rgba(255,244,218,.75)';
      [0,1,2].forEach(i=>{ctx.beginPath();ctx.arc(48+i*12,59+(i%2)*8,3,0,Math.PI*2);ctx.fill();});
    }
    // arm
    ctx.strokeStyle=dark;ctx.lineWidth=8;ctx.beginPath();ctx.moveTo(77,57);ctx.quadraticCurveTo(89,61,88,70);ctx.stroke();
    ctx.strokeStyle=base;ctx.lineWidth=5;ctx.beginPath();ctx.moveTo(77,56);ctx.quadraticCurveTo(88,60,87,68);ctx.stroke();
    // eye and blink
    ctx.fillStyle='#fff';ctx.beginPath();ctx.ellipse(99,24,6,7,0,0,Math.PI*2);ctx.fill();
    ctx.fillStyle=ink;
    if(blink){ctx.strokeStyle=ink;ctx.lineWidth=2.5;ctx.beginPath();ctx.moveTo(94,25);ctx.quadraticCurveTo(99,29,104,25);ctx.stroke();}
    else {ctx.beginPath();ctx.arc(100,24,3,0,Math.PI*2);ctx.fill();}
    // nostril and friendly smile
    ctx.fillStyle=ink;ctx.beginPath();ctx.arc(115,32,1.8,0,Math.PI*2);ctx.fill();
    ctx.strokeStyle=ink;ctx.lineWidth=1.8;ctx.beginPath();ctx.moveTo(101,41);ctx.quadraticCurveTo(108,45,114,40);ctx.stroke();
    // cheek
    ctx.fillStyle='rgba(255,170,155,.45)';ctx.beginPath();ctx.arc(91,39,4,0,Math.PI*2);ctx.fill();
    ctx.restore();
  }
  for(let i=0;i<4;i++)drawFrame(i,'idle',i,false);
  for(let i=0;i<6;i++)drawFrame(6+i,'run',i,false);
  drawFrame(12,'jump',0,false);drawFrame(13,'jump',1,false);
  for(let i=0;i<4;i++)drawFrame(18+i,'idle',i,i===2||i===3);
  for(let i=0;i<cols*rows;i++)sheet.add(i,0,(i%cols)*fw,Math.floor(i/cols)*fh,fw,fh);
  sheet.refresh();
  scene.anims.create({key:'dino-idle',frames:scene.anims.generateFrameNumbers('dino',{start:0,end:3}),frameRate:4,repeat:-1});
  scene.anims.create({key:'dino-run',frames:scene.anims.generateFrameNumbers('dino',{start:6,end:11}),frameRate:12,repeat:-1});
  scene.anims.create({key:'dino-jump',frames:scene.anims.generateFrameNumbers('dino',{start:12,end:13}),frameRate:5,repeat:0});
  scene.anims.create({key:'dino-blink',frames:scene.anims.generateFrameNumbers('dino',{start:18,end:21}),frameRate:5,repeat:0});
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
 const age=ageInfo();const ageNode=$('#petAge');if(ageNode)ageNode.textContent=age.stage+' · '+age.days+' días';if(player&&lastAgeStage&&age.stage!==lastAgeStage){player.setScale(1.05*age.scale);toast('🎉 ¡'+petName+' ha crecido! Ahora es '+age.stage.toLowerCase()+'.');}lastAgeStage=age.stage;
 for(const [k,v] of Object.entries(meters)){const el=$('#'+k);if(el)el.value=Math.round(v);}const inv=$('#inventory');if(inv)inv.textContent=inventory;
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
  const ground=this.physics.add.staticGroup();
  const segments=[[0,1700],[2100,WORLD_W]];
  segments.forEach(([a,b])=>{const w=b-a;const cx=(a+b)/2;const slab=this.add.rectangle(cx,GROUND_Y+40,w,80,0x8b6547).setOrigin(.5);slab.setStrokeStyle(2,0x684a35);this.add.rectangle(cx,GROUND_Y+3,w,10,0x62ad55).setDepth(1);this.add.rectangle(cx,GROUND_Y+13,w,5,0x9bd36a).setDepth(1);for(let j=0;j<Math.floor(w/95);j++){const px=a+24+j*95;this.add.ellipse(px,GROUND_Y+28+(j%3)*13,18,4,0x9b7755).setDepth(1);}this.physics.add.existing(slab,true);slab.body.setSize(w,80);ground.add(slab);});
  // River bed and walkable stepping stones: the ground is genuinely interrupted.
  this.add.rectangle(1900,GROUND_Y+72,400,145,0x39a9c5).setDepth(-1);
  this.add.rectangle(1900,GROUND_Y+8,400,12,0x74d9e8).setDepth(0);
  [1775,1865,1955,2045].forEach((x,i)=>{const stone=this.add.ellipse(x,GROUND_Y+2-(i%2)*8,66,22,0x8e9b91).setStrokeStyle(3,0x687a72);this.physics.add.existing(stone,true);stone.body.setSize(62,18);ground.add(stone);});

  for(let i=0;i<22;i++){const tx=80+i*130;if(tx<1680||tx>2120)makeTree(this,tx,GROUND_Y-5,.75+(i%3)*.12);}
  // River: visible water with a shallow bank and a trigger zone.
  for(let i=0;i<8;i++)this.add.ellipse(1750+i*42,GROUND_Y+15,34,7,0xd7ffff).setDepth(1);
  this.river=this.add.zone(1900,GROUND_Y-22,330,70);this.physics.world.enable(this.river);this.river.body.setAllowGravity(false);this.river.body.setImmovable(true);
  makeDinoTexture(this); makeAppleTexture(this);
  lastAgeStage=ageInfo().stage;player=this.physics.add.sprite(110,GROUND_Y-42,'dino',0).setDepth(4).setScale(1.05*ageInfo().scale);player.anims.play('dino-idle');
  player.setCollideWorldBounds(true);player.setBounce(0.02);player.body.setSize(55,58).setOffset(17,12);
  this.physics.add.collider(player,ground);
  this.cameras.main.startFollow(player,true,0.12,0.12);this.cameras.main.setDeadzone(100,50);
  apples=this.physics.add.staticGroup();
  for(let i=0;i<22;i++){const a=apples.create(260+i*105+(i%3)*17,GROUND_Y-64,'apple');a.refreshBody();}
  this.physics.add.overlap(player,apples,(p,a)=>{a.destroy();score++;inventory++;meters.happiness=Math.min(100,meters.happiness+2);toast('🍎 Manzana guardada. Pulsa COMER para alimentarte.');updateHud();saveProgress();});
  const pals=[['Pipo',560,0xe6a05d],['Luna',1160,0xb68bd8],['Tito',2260,0x68b7d9]];
  pals.forEach(([name,x,c])=>{const npc=this.add.container(x,GROUND_Y-35);npc.add([this.add.ellipse(0,0,42,30,c),this.add.circle(15,-21,14,c),this.add.circle(20,-24,3,0xffffff),this.add.circle(21,-24,1.5,0x243b2c)]);npc.setDepth(3);npc.setSize(55,60);this.physics.world.enable(npc);npc.body.setAllowGravity(false);npc.body.setImmovable(true);npcs.push({name,x,obj:npc,message:name==='Pipo'?'¡Hola! ¿Vienes a jugar?':name==='Luna'?'He visto manzanas cerca del río.':'¡Vamos a chapotear!'});});
  cursors=this.input.keyboard.createCursorKeys();keys=this.input.keyboard.addKeys('A,D,SPACE');
  this.input.on('pointerdown',(pointer)=>{if(pointer.y<this.scale.height-90)return;touchDirection=pointer.x<this.scale.width/2?-1:1;});
  this.input.on('pointerup',()=>{touchDirection=0;});this.input.on('pointerout',()=>{touchDirection=0;});
  // Phaser invoca update() automáticamente: no registrar un segundo listener.
 }
 update(time,delta){
  if(!player)return;
  const left=!isSleeping&&(cursors.left.isDown||keys.A.isDown||touchDirection<0),right=!isSleeping&&(cursors.right.isDown||keys.D.isDown||touchDirection>0);
  if(isSleeping){player.setVelocityX(0);meters.energy=Math.min(100,meters.energy+.22*delta/1000);}
  else if(left){player.setVelocityX(-230);player.setFlipX(true);}else if(right){player.setVelocityX(230);player.setFlipX(false);}else{player.setVelocityX(0);}
  if(!isSleeping&&(cursors.up.isDown||cursors.space.isDown||keys.SPACE.isDown)&&player.body.blocked.down)player.setVelocityY(-520);
  if(!player.body.blocked.down){if(player.anims.currentAnim?.key!=='dino-jump')player.anims.play('dino-jump',true);}else if(Math.abs(player.body.velocity.x)>10){if(player.anims.currentAnim?.key!=='dino-run')player.anims.play('dino-run',true);}else if(player.anims.currentAnim?.key==='dino-blink'&&player.anims.isPlaying){}else if(time-lastBlink>4200){lastBlink=time;player.anims.play('dino-blink',true);player.once('animationcomplete-dino-blink',()=>{if(player?.active&&player.body?.blocked.down&&Math.abs(player.body.velocity.x)<10)player.anims.play('dino-idle',true);});}else if(player.anims.currentAnim?.key!=='dino-idle'){player.anims.play('dino-idle',true);}
  
  if(time-lastHud>1000){const seconds=Math.min(3,(time-lastHud)/1000);meters.hunger=Math.max(0,meters.hunger-.16*seconds);meters.thirst=Math.max(0,meters.thirst-.2*seconds);meters.clean=Math.max(0,meters.clean-.04*seconds);meters.happiness=Math.max(0,meters.happiness-.055*seconds);if(!isSleeping)meters.energy=Math.max(0,meters.energy-(Math.abs(player.body.velocity.x)>20?.12:.025)*seconds);updateHud();lastHud=time;}
  if(time-lastSave>15000){saveProgress();lastSave=time;}
  const near=npcs.find(n=>Math.abs(n.x-player.x)<90);
  $('#zone').textContent=player.x>1700&&player.x<2200?'💧 Riachuelo':player.x>2200?'🌲 Claro del bosque':'🌳 Valle Verde';
  this.nearNpc=near;
 }
}
const config={type:Phaser.AUTO,parent:'scene',width:720,height:460,backgroundColor:'#a9ddf3',physics:{default:'arcade',arcade:{gravity:{y:1250},debug:false}},scale:{mode:Phaser.Scale.RESIZE,autoCenter:Phaser.Scale.CENTER_BOTH},render:{antialias:true,pixelArt:false},scene:[ValleyScene]};

function bindDirection(id,direction){
 const button=$('#'+id);
 const down=e=>{e.preventDefault();touchDirection=direction;if(player)player.setFlipX(direction<0);};
 const up=()=>{touchDirection=0;};
 button.addEventListener('pointerdown',down);
 ['pointerup','pointercancel','lostpointercapture'].forEach(event=>button.addEventListener(event,up));
 window.addEventListener('pointerup',up);window.addEventListener('pointercancel',up);window.addEventListener('blur',up);
}
bindDirection('left',-1);bindDirection('right',1);

function startGame(){
 if(gameStarted)return;gameStarted=true;petName=$('#nameInput').value.trim().slice(0,16)||'Dino';$('#petTitle').textContent=petName;saveProgress();
 $('#creation').hidden=true;$('#game').hidden=false;
 const webApp=window.Telegram?.WebApp;if(webApp){webApp.ready();webApp.expand();}
 new Phaser.Game(config);updateHud();
}
$('#start').addEventListener('click',startGame);
$('#jump').addEventListener('click',()=>{if(isSleeping)wakeUp();if(player?.body.blocked.down)player.setVelocityY(-520);});
function wakeUp(){isSleeping=false;$('#rest').textContent='🌙 Dormir';if(player){player.clearTint();player.setAngle(0);player.setScale(1.05*ageInfo().scale);}toast('☀️ ¡A despertar, '+petName+'!');saveProgress();}

function performAction(kind){
 if(!player||!sceneRef)return;
 if(isSleeping){if(kind==='sleep'){wakeUp();return;}wakeUp();}
 if(actionLock)return;actionLock=true;setTimeout(()=>actionLock=false,450);
 const x=player.x,nearRiver=x>1715&&x<2110,nearNpc=npcs.find(n=>Math.abs(n.x-x)<115);
 if(kind==='eat'){
   if(inventory<1){toast('🎒 No tienes comida. Recoge manzanas por el valle.');return;}
   inventory--;meters.hunger=Math.min(100,meters.hunger+32);meters.happiness=Math.min(100,meters.happiness+5);player.setTint(0xffe6a3);
   sceneRef.time.delayedCall(350,()=>player?.clearTint());toast('😋 '+petName+' se come una manzana.'); 
 }else if(kind==='drink'){
   if(!nearRiver){toast('💧 Busca el riachuelo para beber.');return;}
   meters.thirst=Math.min(100,meters.thirst+42);meters.energy=Math.min(100,meters.energy+4);toast('💧 '+petName+' bebe agua fresca.');
 }else if(kind==='wash'){
   if(!nearRiver){toast('🫧 Para bañarte tienes que entrar en el riachuelo.');return;}
   meters.clean=Math.min(100,meters.clean+55);meters.happiness=Math.min(100,meters.happiness+12);player.setTint(0xb9f2ff);
   sceneRef.time.delayedCall(600,()=>player?.clearTint());toast('🫧 ¡Baño completo! Aseo recuperado.');
 }else if(kind==='play'){
   if(!nearNpc){toast('🎾 Acércate a Pipo, Luna o Tito para jugar.');return;}
   meters.happiness=Math.min(100,meters.happiness+30);meters.energy=Math.max(0,meters.energy-8);
   player.setVelocityY(-300);player.setTint(0xffd5ec);sceneRef.time.delayedCall(500,()=>player?.clearTint());toast('🎉 ¡Has jugado con '+nearNpc.name+'!');
 }else if(kind==='sleep'){
   if(isSleeping){wakeUp();return;}isSleeping=true;touchDirection=0;$('#rest').textContent='☀️ Despertar';player.setVelocity(0,0);player.setTint(0xb7c9bd);player.setAngle(7);toast('🌙 '+petName+' se ha dormido.');
 }
 updateHud();saveProgress();
}
$('#eat').addEventListener('click',()=>performAction('eat'));
$('#drink').addEventListener('click',()=>performAction('drink'));
$('#wash').addEventListener('click',()=>performAction('wash'));
$('#play').addEventListener('click',()=>performAction('play'));
$('#act').addEventListener('click',()=>performAction('play'));
$('#rest').addEventListener('click',()=>performAction('sleep'));
$('#visit').addEventListener('click',()=>{if(!player||!sceneRef)return;if(isSleeping)wakeUp();const n=npcs.reduce((a,b)=>Math.abs(a.x-player.x)<Math.abs(b.x-player.x)?a:b);if(Math.abs(n.x-player.x)<115){meters.happiness=Math.min(100,meters.happiness+10);toast('👋 ¡Has saludado a '+n.name+'!');updateHud();saveProgress();return;}touchDirection=n.x>player.x?1:-1;const distance=Math.abs(n.x-player.x)-90;sceneRef.time.delayedCall(Math.min(6500,distance/230*1000),()=>{touchDirection=0;});toast('👣 ¡Acércate a '+n.name+' para saludar!');});
$('#chat').addEventListener('click',()=>{if(!player)return;const n=npcs.find(p=>Math.abs(p.x-player.x)<115);if(!n){toast('💬 Acércate a Pipo, Luna o Tito para hablar.');return;}meters.happiness=Math.min(100,meters.happiness+8);toast(n.message);updateHud();saveProgress();});
$('#map').addEventListener('click',()=>{if(!player||!sceneRef)return;if(isSleeping)wakeUp();const target=player.x<1500?1900:180;touchDirection=target>player.x?1:-1;sceneRef.time.delayedCall(Math.min(6500,Math.abs(target-player.x)/230*1000),()=>{touchDirection=0;});toast(target>1000?'🗺️ Ruta marcada hacia el riachuelo.':'🗺️ Ruta marcada hacia el valle.');});
$('#rename').addEventListener('click',()=>{const v=prompt('¿Cómo quieres llamar a tu dinosaurio?',petName);if(v?.trim()){petName=v.trim().slice(0,16);$('#petTitle').textContent=petName;toast('💚 ¡Hola, '+petName+'!');saveProgress();}});
window.addEventListener('pagehide',saveProgress);document.addEventListener('visibilitychange',()=>{if(document.hidden)saveProgress();});
document.querySelectorAll('[data-sex]').forEach(b=>b.addEventListener('click',()=>{sex=b.dataset.sex;document.querySelectorAll('[data-sex]').forEach(x=>x.classList.toggle('selected',x===b));$('#preview').textContent=sex==='macho'?'🦖':'🦕';}));
document.querySelectorAll('[data-color]').forEach(b=>b.addEventListener('click',()=>{color=b.dataset.color;document.querySelectorAll('[data-color]').forEach(x=>x.classList.toggle('selected',x===b));$('#preview').style.color=color;}));
$('#preview').textContent=sex==='hembra'?'🦕':'🦖';$('#preview').style.color=color;
$('#nameInput').value=petName;document.querySelectorAll('[data-sex]').forEach(x=>x.classList.toggle('selected',x.dataset.sex===sex));document.querySelectorAll('[data-color]').forEach(x=>x.classList.toggle('selected',x.dataset.color===color));
