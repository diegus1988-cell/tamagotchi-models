// Rex 249 mask propagation harness; uses the exact current-body transforms.
// This is an isolated QA module, not a production replacement.
const DINO_BODY_FRAMES=Object.freeze({
 cold:[[0,1,0,1,0,-1.2],[0,1,0,1,0,1.2],[0,1,0,1,0,-.8],[0,1,0,1,0,.8]],
 pant:[[0,1.016,-.027],[0,1.052,-.038],[1,1.003,-.045],[0,1.041,-.028]],
 sorrow:[[28,.986,.008],[29,.975,.013],[28,.969,.016],[29,.985,.008]],
 // Use the ordinary footfall sequence. Lower the head and chest around the sole,
 // rather than moving or scaling the physics sprite as it walks.
 'tired-walk':[[48,.92,-.044,.99],[49,.90,-.052,.99],[50,.915,-.046,.99],[51,.922,-.038,.99],[52,.90,-.051,.99],[53,.914,-.047,.99]],
 'tired-run':[[6,.93,-.052,.99],[7,.912,-.064,.99],[8,.923,-.061,.99],[9,.935,-.046,.99],[10,.914,-.063,.99],[11,.926,-.058,.99]],
 lean:[[66,.995,0],[66,.965,-.023],[66,.937,-.033]],
 // Direction is baked around the paws, so touch feedback never moves the collider.
 'lean-left':[[66,.995,.021],[66,.968,.060],[66,.942,.105],[66,.954,.090],[66,.976,.049],[66,.995,.014]],
 'lean-right':[[66,.995,-.021],[66,.968,-.060],[66,.942,-.105],[66,.954,-.090],[66,.976,-.049],[66,.995,-.014]],
 soften:[[0,.980,0],[1,.998,0],[0,1.014,.003]],
 wake:[[34,1,0],[35,1.012,.003],[20,.72,.035,.98,-28],[19,.84,.026,1,-17],
  [18,.92,.012,1,-7],[0,.97,.004],[0,.92,-.044,1.04],[0,.95,-.036,1.035],[1,1.015,-.012],[0,1,0]],
 'scoot-glide':[[0,.97,-.022,1,-10],[1,.985,-.027,1,-10]],
 'scoot-push':[[0,.97,-.052,1,-10,0,-1],[1,.98,-.048,1,-10,0,1]],
 'scoot-brake':[[0,.94,.037,1,-10],[1,.952,.043,1,-10]],
 'cycle-rest':[[0,.96,-.035,1,-19,-16,0],[1,.97,-.035,1,-19,-16,0]],
 'cycle-pedal':Array.from({length:8},(_,i)=>[i%2,.965,-.042,1,-19,-16,0,rexBikePedalAngle(i)]),
 'cycle-brake':[[0,.94,.02,1,-20,-16,0],[1,.96,.04,1,-19,-16,0]],
 'moto-rest':[[0,.97,-.045,1,-12,-23,0],[1,.98,-.041,1,-12,-23,0]],
 'moto-brake':[[0,.95,.023,1,-13,-22,0],[1,.97,.032,1,-12,-22,0]]
});
const DINO_BODY_TEMPOS={cold:10,pant:8,sorrow:2,'tired-walk':8.3,'tired-run':11.1,lean:6,'lean-left':10,'lean-right':10,soften:2.5,wake:10,'scoot-glide':4,'scoot-push':6,'scoot-brake':6,'cycle-rest':4,'cycle-pedal':7,'cycle-brake':7,'moto-rest':4,'moto-brake':7};
function paintDinoBodyFrame(ctx,source,index,desc,w=160,h=144){
 const [frame,squash,lean,width=1,dy=0,dx=0]=desc,x=index%6*w,y=Math.floor(index/6)*h,sole=132;
 ctx.save();ctx.beginPath();ctx.rect(x,y,w,h);ctx.clip();
 ctx.translate(x+w/2,y+sole);ctx.transform(width,0,lean,squash,dx,dy);
 ctx.drawImage(source,frame%6*w,Math.floor(frame/6)*h,w,h,-w/2,-sole,w,h);
 ctx.restore();
}
// Hip, knee, ankle and claw of each actual painted leg. These are source
// atlas coordinates, not new flat-colored limbs drawn over the dinosaur.
const DINO_MOUNTED_TEXTURE_LEGS=[
 [[[83,92],[83,109],[85,122],[99,125]],[[63,88],[54,107],[52,122],[65,126]]],
 [[[89,92],[81,109],[87,119],[100,124]],[[73,88],[59,107],[52,120],[65,125]]],
 [[[90,92],[83,109],[88,119],[102,124]],[[71,88],[57,106],[51,119],[67,125]]],
 [[[90,92],[83,108],[87,120],[102,125]],[[70,88],[58,107],[51,120],[66,125]]]
];
// Original painted shoulders, elbows and claws for baby, young, adult, elder.
const DINO_MOUNTED_TEXTURE_ARMS=[
 [[93,90],[100,99],[107,107]],[[106,82],[113,90],[114,97]],
 [[108,76],[112,83],[113,89]],[[105,88],[109,96],[109,103]]
];
const DINO_MOUNTED_CONTACTS=Object.freeze({
 scooter:Object.freeze({seat:[75,92],grip:[104,88],feet:[[69,117],[88,117]]}),
 bike:Object.freeze({seat:[59,82],grip:[102,81],feet:[[76,114],[86,118]]}),
 motorbike:Object.freeze({seat:[56,88],grip:[100,79],feet:[[81,114],[87,114]]})
});
// Candidate bike geometry in the same 160x144 cell as the rider.
// The ground stays at y=132. The bike artwork uses wheel radius 13,
// axle y=3, crank [-2,-2], saddle [-21,-34], bars near [20,-35].
// Scale the whole bicycle around the ground, not only the Rex.
function rexBikeGeometry(age,angle=0){
 if(!Number.isInteger(age)||age<0||age>3||!Number.isFinite(angle))throw Error('Invalid bike pose');
 const scale=age===0?.8:1;
 const point=(x,y)=>[80+x*scale,132+(y-16)*scale];
 const radius=Math.hypot(8,4);
 const feet=[angle+Math.PI,angle].map(a=>point(-2+radius*Math.cos(a),-2+radius*Math.sin(a)));
 return {scale,seat:point(-21,-34),grip:point(20,-35),crank:point(-2,-2),feet,radius:radius*scale,
  wheels:[point(-43,3),point(43,3)],wheelRadius:13*scale};
}
function rexBikePoseAngle(phase){return Math.atan2(4,8)+(phase<0?Math.PI:0);}
function rexBikePedalAngle(index){return Math.atan2(4,8)+((index%8+8)%8)*Math.PI/4;}
// Shared phase for the painted crank and the rider's feet. Keep this
// preview independent of the existing 152-slot runtime atlas.
function rexBikeMotion(previous={},input={}){
 const tau=2*Math.PI,wrap=a=>((a%tau)+tau)%tau;
 const angle=Number.isFinite(previous.angle)?wrap(previous.angle):rexBikePoseAngle(0);
 const wheel=Number.isFinite(previous.wheel)?wrap(previous.wheel):0;
 const age=input.age??0,g=rexBikeGeometry(age,angle),scale=input.worldScale??1;
 if(!Number.isFinite(scale)||scale<=0)throw Error('Invalid rider scale');
 const distance=Number.isFinite(input.distance)&&Math.abs(input.distance)<95?Math.abs(input.distance):0;
 const rolling=!input.reduce&&distance>0;
 const pedaling=rolling&&input.grounded===true&&!input.braking&&Math.abs(input.speed??0)>24;
 // One crank revolution per two wheel revolutions; coast without pedaling.
 const delta=rolling?distance/(g.wheelRadius*scale):0;
 return {angle:wrap(angle+(pedaling?delta/2:0)),wheel:wrap(wheel+delta),pedaling};
}
function paintRexBikeCrank(ctx,age,angle){
 const g=rexBikeGeometry(age,angle),[x,y]=g.crank;
 ctx.save();ctx.lineCap='round';ctx.lineJoin='round';
 for(const [i,[fx,fy]] of g.feet.entries()){
  ctx.strokeStyle=i===0?'#687b70':'#b9cbc0';ctx.lineWidth=2*g.scale;
  ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(fx,fy);ctx.stroke();
  ctx.strokeStyle='#293d39';ctx.lineWidth=2.4*g.scale;
  ctx.beginPath();ctx.moveTo(fx-3*g.scale,fy);ctx.lineTo(fx+3*g.scale,fy);ctx.stroke();
 }
 ctx.restore();return g;
}
function paintRexBikePreview(ctx,source,index,age,motion,braking=false){
 const angle=motion.angle,desc=DINO_BODY_FRAMES[braking?'cycle-brake':'cycle-pedal'][0];
 // Render the visible crank and the rider from the same angle, in the same
 // cell. The vehicle frame itself is supplied by the existing art renderer.
 ctx.save();ctx.translate(index%6*160,Math.floor(index/6)*144);
 const geometry=paintRexBikeCrank(ctx,age,angle);ctx.restore();
 paintMountedDinoFrame(ctx,source,index,desc,braking?'cycle-brake':'cycle-pedal',false,age,angle);
 return geometry;
}
// Vehicle contact points derived from the current painted deck, grips,
// saddle and footrests. All coordinates use the unflipped rider cell.
function rexMotorScooterGeometry(sku,age){
 if(!['scooter','motorbike'].includes(sku)||!Number.isInteger(age)||age<0||age>3)throw Error('Invalid mount');
 const scooter=sku==='scooter',scale=age===0?.85:1,ground=132;
 const point=(x,y)=>[80+x*scale,ground+(y-(scooter?12:17))*scale];
 return {scale,ground,seat:scooter?point(-5,-28):point(-24,-27),grip:scooter?point(24,-32):point(19,-37),
  feet:scooter?[point(-11,-3),point(8,-3)]:[point(5,0),point(12,0)],
  wheelRadius:(scooter?7:14)*scale,wheels:(scooter?[-28,28]:[-45,45]).map(x=>point(x,scooter?5:3))};
}
function rexScooterPushFoot(geometry,phase){
 if(!Number.isFinite(phase))throw Error('Invalid push phase');
 const p=((phase%1)+1)%1,[x,y]=geometry.feet[0],s=geometry.scale;
 // Lower, plant, sweep backward, then lift and return to the deck.
 const knots=[[0,x,y],[.2,x+4*s,geometry.ground],[.65,x-20*s,geometry.ground],[.85,x-12*s,y-5*s],[1,x,y]];
 let i=1;while(p>knots[i][0])i++;
 const [a,ax,ay]=knots[i-1],[b,bx,by]=knots[i],t=(p-a)/(b-a);
 const u=i===2?t:t*t*(3-2*t);
 return [ax+(bx-ax)*u,ay+(by-ay)*u];
}
function rexMotorScooterMotion(previous={},input={}){
 const g=rexMotorScooterGeometry(input.sku,input.age),wrap=(n,m)=>((n%m)+m)%m;
 const wheel=Number.isFinite(previous.wheel)?wrap(previous.wheel,2*Math.PI):0;
 const phase=Number.isFinite(previous.phase)?wrap(previous.phase,1):0;
 const scale=input.worldScale??1;if(!Number.isFinite(scale)||scale<=0)throw Error('Invalid world scale');
 const distance=Number.isFinite(input.distance)&&Math.abs(input.distance)<95?Math.abs(input.distance):0;
 const rolling=!input.reduce&&distance>0,grounded=input.grounded===true;
 const braking=grounded&&!input.reduce&&input.braking===true;
 const pushing=input.sku==='scooter'&&grounded&&!braking&&rolling&&input.accelerating===true&&Math.abs(input.speed??0)>18&&Math.abs(input.speed??0)<290;
 const dt=Number.isFinite(input.dt)?Math.max(0,Math.min(70,input.dt)):0;
 return {wheel:wrap(wheel+(rolling?distance/(g.wheelRadius*scale):0),2*Math.PI),
  phase:pushing?wrap(phase+dt/520,1):0,pose:braking?'brake':pushing?'push':input.sku==='scooter'?'glide':'rest'};
}
function dinoMountedAnchors(name,age,phase=0,bikeAngle){
 const sku=name.startsWith('scoot-')?'scooter':name.startsWith('moto-')?'motorbike':'bike';
 const bike=sku==='bike'?rexBikeGeometry(age,Number.isFinite(bikeAngle)?bikeAngle:rexBikePoseAngle(phase)):null;
 const contacts=bike??rexMotorScooterGeometry(sku,age),brake=name.endsWith('-brake'),push=name==='scoot-push',pedal=name==='cycle-pedal';
 const [x,y]=contacts.seat, short=age===0?1:0,elder=age===3?1:0;
 const grip=contacts.grip;
 return {
  sku,seat:[x,y],grip,
  legs:contacts.feet.map(([fx,fy],i)=>{
   const step=pedal?(bike?(contacts.feet[i][1]-contacts.crank[1])/contacts.radius:(i===0?-phase:phase)):0, kick=push&&i===0;
   const foot=kick?rexScooterPushFoot(contacts,phase<0?.35:.85):[fx,fy];
   const hip=[x+(i?4:-3),y-6-short*2];
   const knee=[sku==='scooter'?foot[0]-3:x+(sku==='motorbike'?25:17)+(i?4:-3),y+(sku==='scooter'?11:8)+step*3+(kick?4:0)];
   return [hip,knee,[foot[0]-4,foot[1]-3],foot];
  }),
  arms:[0,1].map(i=>[[x+22+short*4-elder*2,y-14+(i?0:1)],[grip[0]-8,grip[1]+(i?2:5)+(brake?1:0)],[grip[0]+(i?0:2),grip[1]]])
 };
}
function paintDinoMountedStrip(ctx,source,frame,a,b,c,d,half,thickness=1){
 const [sx,sy]=a,[ex,ey]=b,sl=Math.hypot(ex-sx,ey-sy),tl=Math.hypot(d[0]-c[0],d[1]-c[1]);
 if(sl<1||tl<1)return;
 const sa=Math.atan2(ey-sy,ex-sx),ta=Math.atan2(d[1]-c[1],d[0]-c[0]);
 ctx.save();ctx.translate(c[0],c[1]);ctx.rotate(ta);ctx.scale(tl/sl,thickness);
 ctx.beginPath();ctx.roundRect(-2,-half,sl+4,half*2,Math.min(3,half));ctx.clip();
 ctx.rotate(-sa);ctx.translate(-sx,-sy);
 ctx.drawImage(source,frame%6*160,Math.floor(frame/6)*144,160,144,0,0,160,144);
 ctx.restore();
}
function paintMountedDinoFrame(ctx,source,index,desc,name,coat=false,age=rexAgeIds[ageInfo().stage]??0,bikeAngle){
 const w=160,h=144,x=index%6*w,y=Math.floor(index/6)*h;
 const rig=dinoMountedAnchors(name,age,desc[6]??0,bikeAngle??desc[7]),frame=desc[0],cycle=rig.sku!=='scooter';
 // Remap the original painted atlas. Nothing is drawn on top of the Rex to
 // imitate another leg: contours, skin, claws and the tail come from its frame.
 const bodyDesc=desc.slice();
 const oldSeat=DINO_MOUNTED_CONTACTS[rig.sku].seat;
 bodyDesc[4]=(desc[4]??0)+rig.seat[1]-oldSeat[1];bodyDesc[5]=(desc[5]??0)+rig.seat[0]-oldSeat[0];
 paintDinoBodyFrame(ctx,source,index,bodyDesc,w,h);
 ctx.save();ctx.beginPath();ctx.rect(x,y,w,h);ctx.clip();ctx.translate(x,y);
 ctx.clearRect(44,rig.seat[1]+10,101,144-(rig.seat[1]+10));
 const strips=DINO_MOUNTED_TEXTURE_LEGS[age]??DINO_MOUNTED_TEXTURE_LEGS[0];
 for(let side=0;side<2;side++){
  const far=side===0,target=rig.legs[side];
  for(let i=0;i<3;i++){
   paintDinoMountedStrip(ctx,source,frame,strips[side][i],strips[side][i+1],target[i],target[i+1],[8.6,6.6,5.6][i],far?.70:.90);
  }
 }
 if(!coat){
  const arm=DINO_MOUNTED_TEXTURE_ARMS[age]??DINO_MOUNTED_TEXTURE_ARMS[0];
  for(let side=0;side<2;side++){
   const target=rig.arms[side];
   for(let i=0;i<2;i++)paintDinoMountedStrip(ctx,source,frame,arm[i],arm[i+1],target[i],target[i+1],cycle?3.9:3.65,side===0?.73:.97);
  }
 }
 ctx.restore();
}

const labels=[[0,0,0],[255,0,0],[0,255,0],[0,0,255],[255,255,0],[255,0,255]];
// Mirror the painted silhouette's alpha, including unassigned/protected areas.
// An opaque claw in the foreground must occlude a colored limb behind it.
// Partial source coverage is conservatively protected in this draft.
function encodeRexMaskPixels(mask,art){
 if(mask.length!==art.length||mask.length%4)throw Error('Máscara y arte incompatibles');
 const encoded=new Uint8ClampedArray(mask.length);
 for(let i=0;i<mask.length;i+=4){
  if(!art[i+3])continue;
  const id=mask[i+3]===255&&mask[i]<=5?mask[i]:0;
  encoded.set(labels[id],i);encoded[i+3]=art[i+3];
 }
 return encoded;
}
function encodeRexMask(mask,base,w,h){
 const c=Object.assign(document.createElement('canvas'),{width:w,height:h}),g=c.getContext('2d'),d=g.createImageData(w,h);
 const art=base.getContext('2d',{willReadFrequently:true}).getImageData(0,0,w,h).data;
 d.data.set(encodeRexMaskPixels(mask,art));g.putImageData(d,0,0);return c;
}
function propagateRexBodyMasks(mask,base,age){
 const w=960,h=2016;if(mask.length!==w*h*4||base.width!==w||base.height!==h)throw Error('Atlas incorrecto');
 const source=encodeRexMask(mask,base,w,h),count=Object.values(DINO_BODY_FRAMES).reduce((n,f)=>n+f.length,0),height=Math.ceil(count/6)*144;
 const canvas=()=>Object.assign(document.createElement('canvas'),{width:w,height});
 const mc=canvas(),bc=canvas(),mg=mc.getContext('2d',{willReadFrequently:true}),bg=bc.getContext('2d',{willReadFrequently:true});mg.imageSmoothingEnabled=false;
 const mapping=[];let index=0;
 for(const [name,frames] of Object.entries(DINO_BODY_FRAMES))for(const desc of frames){
  const mounted=/^(?:scoot|cycle|moto)-/.test(name);
  if(mounted){paintMountedDinoFrame(mg,source,index,desc,name,false,age);paintMountedDinoFrame(bg,base,index,desc,name,false,age)}else{paintDinoBodyFrame(mg,source,index,desc);paintDinoBodyFrame(bg,base,index,desc)}
  mapping.push({index,sourceFrame:desc[0],name});index++;
 }
 const raw=mg.getImageData(0,0,w,height).data,art=bg.getImageData(0,0,w,height).data,out=new Uint8ClampedArray(raw.length);
 let protectedAmbiguous=0,clippedOutside=0;
 for(let i=0;i<raw.length;i+=4){
  if(!art[i+3]){if(raw[i+3])clippedOutside++;continue}
  if(!raw[i+3])continue;
  const distances=labels.map(rgb=>Math.hypot(rgb[0]-raw[i],rgb[1]-raw[i+1],rgb[2]-raw[i+2]));const min=Math.min(...distances),id=distances.indexOf(min);
  // Never invent an anatomical label at blended boundaries.
  if(min>24){protectedAmbiguous++;out[i+3]=Math.min(raw[i+3],art[i+3]);continue}
  out[i]=id;out[i+3]=Math.min(raw[i+3],art[i+3]);
 }
 return {mask:out,art,canvas:bc,mapping,width:w,height,protectedAmbiguous,clippedOutside};
}
export {propagateRexBodyMasks,DINO_BODY_FRAMES,encodeRexMaskPixels,rexBikeGeometry,rexBikePoseAngle,dinoMountedAnchors,rexBikeMotion,paintRexBikeCrank,paintRexBikePreview,rexMotorScooterGeometry,rexScooterPushFoot,rexMotorScooterMotion};
