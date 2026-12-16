// Browser QA of real current-Rex art and the exact atlas functions in game.js.
// Never serves or changes the live game, account data, or approved art.
import {readFile, mkdir, writeFile} from 'node:fs/promises';
import {chromium} from 'playwright';
const source=await readFile('src/game.js','utf8');
const start=source.indexOf('function rexPoseRow('),end=source.indexOf('function paintCurrentRexFrame(');
if(start<0||end<=start)throw Error('Runtime atlas function markers missing');
const runtime=source.slice(start,end);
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
 const results=await page.evaluate(async ({runtime,moduleSource,pose,assets})=>{
  const load=async src=>{const im=new Image();im.src=src;await im.decode();return im;};
  const rexPoses=await load(pose);
  const draw=new Function('rexPoses','DINO_JUNGLE_GREEN',runtime+';return paintSharedCurrentRexAtlas;')(rexPoses,'#378655');
  const qa=new Function(moduleSource+';return {buildRexDraftAtlas,propagateRexBodyMasks,applyRexZonePalette,auditRexZoneChange};')();
  const palette={skin:'#20b6aa',crest:'#df3a35',spots:'#382932',belly:'#f5df25',eyes:'#945bd4'};
  const stages=['Bebé','Joven','Adulto','Anciano'],scales=[.96,1.08,1.21,1.23],out=[];
  for(const a of assets){
   const base=Object.assign(document.createElement('canvas'),{width:960,height:2016});
   const ctx=base.getContext('2d',{willReadFrequently:true});
   draw(ctx,await load(a.url),{stage:stages[a.age],variant:a.sex,skin:'#f28a27',scale:scales[a.age]});
   const raw=ctx.getImageData(0,0,960,2016);
   const draft=qa.buildRexDraftAtlas(base,a.age,a.sex);
   const body=qa.propagateRexBodyMasks(draft.mask,base,a.age);
   const checks=[];
   for(const zone of Object.keys(palette)){
    const p={[zone]:palette[zone]},changed=qa.applyRexZonePalette(raw.data,draft.mask,960,2016,p),audit=qa.auditRexZoneChange(raw.data,changed,draft.mask,p);
    checks.push({zone,...audit});
   }
   const colored=qa.applyRexZonePalette(raw.data,draft.mask,960,2016,palette);
   const preview=ctx.createImageData(960,2016);preview.data.set(colored);ctx.putImageData(preview,0,0);
   const bodyAudit=qa.auditRexZoneChange(body.art,qa.applyRexZonePalette(body.art,body.mask,body.width,body.height,palette),body.mask,palette);
   out.push({key:a.age+'-'+a.sex,baseFrames:draft.report.length,bodyFrames:body.mapping.length,lowCoverage:draft.report.filter(r=>r.coverage<.7).length,flaggedTransitions:draft.transitions.filter(t=>t.review.length).length,checks,bodyAudit,report:draft.report,transitions:draft.transitions,preview:base.toDataURL('image/png')});
  }
  return out;
 },{runtime,moduleSource,pose,assets});
 for(const r of results){
  await writeFile(dir+'/'+r.key+'-preview.png',Buffer.from(r.preview.split(',')[1],'base64'));delete r.preview;
  console.log(r.key,'skin gap repairs',r.report.reduce((n,f)=>n+(f.babySkinRefinement??0),0),'classification below 90%',r.report.filter(f=>f.classification?.classifiedCoverage<.9).map(f=>[f.frame,f.classification.classifiedCoverage,f.classification.unassigned]));
  console.log(r.key,'base',r.baseFrames,'body',r.bodyFrames,'lowCoverage',r.lowCoverage,'flaggedTransitions',r.flaggedTransitions,'outside',r.checks.reduce((n,x)=>n+x.outsideChanges,0)+r.bodyAudit.outsideChanges,'alpha',r.checks.reduce((n,x)=>n+x.alphaChanges,0)+r.bodyAudit.alphaChanges);
 }
 await writeFile(dir+'/report.json',JSON.stringify({status:'draft-not-approved',variants:results},null,2));
 if(results.length!==8||results.some(r=>r.baseFrames!==84||r.bodyFrames!==68||[...r.checks,r.bodyAudit].some(x=>x.outsideChanges||x.alphaChanges)))throw Error('Mask isolation failed');
 console.log('All 1216 runtime cells rendered; visual approval still required.');
}finally{await browser.close();}
