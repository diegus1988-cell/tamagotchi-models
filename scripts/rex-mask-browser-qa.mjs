// Browser QA of real current-Rex art and the exact atlas functions in game.js.
// Never serves or changes the live game, account data, or approved art.
import {readFile, mkdir, writeFile} from 'node:fs/promises';
import {chromium} from 'playwright';
const source=await readFile('src/game.js','utf8');
const start=source.indexOf('function rexPoseRow('),end=source.indexOf('function paintCurrentRexFrame(');
if(start<0||end<=start)throw Error('Runtime atlas function markers missing');
const runtime=source.slice(start,end);
const bodyStart=source.indexOf('const DINO_BODY_FRAMES='),bodyEnd=source.indexOf('function makeDinoBodyPoses(',bodyStart);
if(bodyStart<0||bodyEnd<=bodyStart)throw Error('Runtime body atlas markers missing');
const runtimeBody=source.slice(bodyStart,bodyEnd);
const mods=['rex-zone-palette','rex-idle-mask-drafts','rex-special-mask-drafts','rex-gait-mask-registration-qa','rex-care-mask-drafts','rex-full-mask-draft-qa','rex-body-mask-propagation-qa'];
const moduleSource=(await Promise.all(mods.map(async m=>(await readFile('src/'+m+'.js','utf8')).replace(/^import .*$/gm,'').replace(/^export \{[^}]+\};?$/gm,'').replace(/^export function /gm,'function ')))).join('\n');
// Modules are scoped separately so their constants do not collide with runtime.
const browser=await chromium.launch({headless:true});
const page=await browser.newPage();
const dir='rex-mask-report';await mkdir(dir,{recursive:true});
try{
 const pose='data:image/webp;base64,'+(await readFile('art/rex/poses-v1.webp')).toString('base64');
 const assets=[];
 for(let age=0;age<4;age++)for(const sex of ['macho','hembra'])assets.push({age,sex,url:'data:image/webp;base64,'+(await readFile('art/rex/rex-'+age+'-'+sex+'.webp')).toString('base64')});
 const results=await page.evaluate(async ({runtime,runtimeBody,moduleSource,pose,assets})=>{
  const load=async src=>{const im=new Image();im.src=src;await im.decode();return im;};
  const rexPoses=await load(pose);
  const draw=new Function('rexPoses','DINO_JUNGLE_GREEN',runtime+';return paintSharedCurrentRexAtlas;')(rexPoses,'#378655');
  const qa=new Function(moduleSource+';return {buildRexDraftAtlas,propagateRexBodyMasks,applyRexZonePalette,auditRexZoneChange};')();
  const motor=new Function(runtimeBody+';return {DINO_BODY_FRAMES,paintMountedDinoFrame,paintDinoBodyFrame};')();
  const palette={skin:'#20b6aa',crest:'#df3a35',spots:'#382932',belly:'#f5df25',eyes:'#945bd4'};
  const stages=['Bebé','Joven','Adulto','Anciano'],scales=[0.88,1.02,1.17,1.12],out=[];
  for(const a of assets){
   const base=Object.assign(document.createElement('canvas'),{width:960,height:2016});
   const ctx=base.getContext('2d',{willReadFrequently:true});
   draw(ctx,await load(a.url),{stage:stages[a.age],variant:a.sex,skin:'#f28a27',scale:scales[a.age]});
   const raw=ctx.getImageData(0,0,960,2016);
   const draft=qa.buildRexDraftAtlas(base,a.age,a.sex);
   const body=qa.propagateRexBodyMasks(draft.mask,base,a.age);
   const live=Object.assign(document.createElement('canvas'),{width:body.width,height:body.height});
   const lc=live.getContext('2d',{willReadFrequently:true});let index=0;
   for(const [name,frames] of Object.entries(motor.DINO_BODY_FRAMES))for(const desc of frames){
    if(/^(?:scoot|cycle|moto)-/.test(name))motor.paintMountedDinoFrame(lc,base,index,desc,name,false,a.age);
    else motor.paintDinoBodyFrame(lc,base,index,desc);index++;
   }
   const actual=lc.getImageData(0,0,body.width,body.height).data;
   let runtimeMismatch=0;for(let i=0;i<actual.length;i+=4)if(actual[i]!==body.art[i]||actual[i+1]!==body.art[i+1]||actual[i+2]!==body.art[i+2]||actual[i+3]!==body.art[i+3])runtimeMismatch++;
   if(index!==body.mapping.length)throw Error('Runtime body count mismatch');
   const checks=[];
   for(const zone of Object.keys(palette)){
    const p={[zone]:palette[zone]},changed=qa.applyRexZonePalette(raw.data,draft.mask,960,2016,p),audit=qa.auditRexZoneChange(raw.data,changed,draft.mask,p);
    checks.push({zone,...audit});
   }
   const colored=qa.applyRexZonePalette(raw.data,draft.mask,960,2016,palette);
   const preview=ctx.createImageData(960,2016);preview.data.set(colored);ctx.putImageData(preview,0,0);
   const bodyColored=qa.applyRexZonePalette(body.art,body.mask,body.width,body.height,palette);
   const bodyAudit=qa.auditRexZoneChange(body.art,bodyColored,body.mask,palette);
   const bodyPreview=lc.createImageData(body.width,body.height);bodyPreview.data.set(bodyColored);lc.putImageData(bodyPreview,0,0);
   // Small visual proof of the actual rendered frames. Original and
   // recolored versions use identical background and cell geometry.
   let review=null,gaitReview=null;
   if(a.age===0){
    const original=Object.assign(document.createElement('canvas'),{width:960,height:2016});
    original.getContext('2d').putImageData(raw,0,0);
    const frames=[0,6,12,18,24,28,32,36,40,44,48,54,60,66,70,78];
    const board=Object.assign(document.createElement('canvas'),{width:640,height:frames.length/4*304});
    const bc=board.getContext('2d');bc.fillStyle='#e9eef0';bc.fillRect(0,0,board.width,board.height);
    for(let i=0;i<frames.length;i++){
     const f=frames[i],sx=f%6*160,sy=Math.floor(f/6)*144,x=i%4*160,y=Math.floor(i/4)*304;
     bc.fillStyle='#263a42';bc.font='12px sans-serif';bc.fillText('Frame '+f,x+4,y+12);
     bc.drawImage(original,sx,sy,160,144,x,y+14,160,144);
     bc.drawImage(base,sx,sy,160,144,x,y+158,160,144);
    }
    review=board.toDataURL('image/jpeg',.84);
    const gait=Object.assign(document.createElement('canvas'),{width:960,height:616});
    const gc=gait.getContext('2d');gc.fillStyle='#e9eef0';gc.fillRect(0,0,gait.width,gait.height);
    for(const [row,start] of [6,48].entries())for(let i=0;i<6;i++){
     const f=start+i,sx=f%6*160,sy=Math.floor(f/6)*144,x=i*160,y=row*308;
     gc.fillStyle='#263a42';gc.font='12px sans-serif';gc.fillText((row?'Walk ':'Run ')+(i+1),x+4,y+12);
     gc.drawImage(original,sx,sy,160,144,x,y+14,160,144);
     // Magnify the lower limbs without altering their pose.
     gc.drawImage(original,sx+36,sy+80,84,60,x,y+164,160,114);
     gc.strokeStyle='#7d9ca5';gc.beginPath();gc.moveTo(x,y+146);gc.lineTo(x+160,y+146);gc.stroke();
    }
    gaitReview=gait.toDataURL('image/jpeg',.87);
   }
   out.push({key:a.age+'-'+a.sex,baseFrames:draft.report.length,bodyFrames:body.mapping.length,lowCoverage:draft.report.filter(r=>r.coverage<.7).length,flaggedTransitions:draft.transitions.filter(t=>t.review.length).length,checks,bodyAudit,runtimeMismatch,report:draft.report,transitions:draft.transitions,preview:base.toDataURL('image/png'),bodyPreview:live.toDataURL('image/png'),review,gaitReview});
  }
  return out;
 },{runtime,runtimeBody,moduleSource,pose,assets});
 for(const r of results){
  await writeFile(dir+'/'+r.key+'-preview.png',Buffer.from(r.preview.split(',')[1],'base64'));delete r.preview;
  await writeFile(dir+'/'+r.key+'-body-preview.png',Buffer.from(r.bodyPreview.split(',')[1],'base64'));delete r.bodyPreview;
  if(r.review){const encoded=r.review.split(',')[1];await writeFile(dir+'/'+r.key+'-review.jpg',Buffer.from(encoded,'base64'));for(let i=0;i<encoded.length;i+=10000)console.log('REX_REVIEW:'+r.key+':'+(i/10000)+':'+encoded.slice(i,i+10000));}delete r.review;
  if(r.gaitReview){const encoded=r.gaitReview.split(',')[1];await writeFile(dir+'/'+r.key+'-gait-review.jpg',Buffer.from(encoded,'base64'));for(let i=0;i<encoded.length;i+=10000)console.log('REX_GAIT:'+r.key+':'+(i/10000)+':'+encoded.slice(i,i+10000));}delete r.gaitReview;
  console.log(r.key,'cycle consensus additions',r.report.reduce((n,f)=>n+(f.cycleConsensus?.added??0),0),'protected recovered',r.report.reduce((n,f)=>n+(f.cycleConsensus?.protectedPixels??0),0));
  console.log(r.key,'skin gap repairs',r.report.reduce((n,f)=>n+(f.babySkinRefinement??0),0),'classification below 90%',r.report.filter(f=>f.classification?.classifiedCoverage<.9).map(f=>[f.frame,f.classification.classifiedCoverage,f.classification.unassigned]));
  console.log(r.key,'base',r.baseFrames,'body',r.bodyFrames,'lowCoverage',r.lowCoverage,'flaggedTransitions',r.flaggedTransitions,'outside',r.checks.reduce((n,x)=>n+x.outsideChanges,0)+r.bodyAudit.outsideChanges,'runtimeMismatch',r.runtimeMismatch,'alpha',r.checks.reduce((n,x)=>n+x.alphaChanges,0)+r.bodyAudit.alphaChanges);
 }
 await writeFile(dir+'/report.json',JSON.stringify({status:'draft-not-approved',variants:results},null,2));
 if(results.length!==8||results.some(r=>r.baseFrames!==84||r.bodyFrames!==74||r.runtimeMismatch!==0||[...r.checks,r.bodyAudit].some(x=>x.outsideChanges||x.alphaChanges)))throw Error('Mask isolation failed');
 console.log('All 1264 runtime cells rendered; visual approval still required.');
}finally{await browser.close();}
