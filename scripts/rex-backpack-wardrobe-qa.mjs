// Inspect actual game garment layers in the real 84 base + 74 mounted/body cells.
// Generates contact sheets for manual approval. No production or account writes.
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {chromium} from 'playwright';
const s=await readFile('src/game.js','utf8');
const section=(a,b)=>{const i=s.indexOf(a),j=s.indexOf(b,i);if(i<0||j<0)throw Error('Missing '+a);return s.slice(i,j);};
const runtime=section('function rexPoseRow(','function paintCurrentRexFrame(');
const body=section('const DINO_BODY_FRAMES=','function makeDinoBodyPoses(');
const wear=section('function shelterCanvasTools(','function paintLuxuryShelterOutside(')+section('function wardrobeCrown(','function rexBagPreviewBounds(');
const sizes=section('const REX_WORLD_SCALE','function ageInfo(')+section('function rexBagPreviewBounds(','function paintDinoWardrobePreview(');
const images=[];
for(let age=0;age<4;age++)for(const sex of ['macho','hembra'])images.push({age,sex,src:'data:image/webp;base64,'+(await readFile('art/rex/rex-'+age+'-'+sex+'.webp')).toString('base64')});
const pose='data:image/webp;base64,'+(await readFile('art/rex/poses-v1.webp')).toString('base64');
const browser=await chromium.launch({headless:true});
try{
 const page=await browser.newPage();
 const results=await page.evaluate(async({runtime,body,wear,sizes,images,pose})=>{
 const load=async src=>{const i=new Image();i.src=src;await i.decode();return i;};
 const rexPoses=await load(pose),paint=new Function('rexPoses','DINO_JUNGLE_GREEN',runtime+';return paintSharedCurrentRexAtlas;')(rexPoses,'#378655');
 const motor=new Function(body+';return {DINO_BODY_FRAMES,paintMountedDinoFrame,paintDinoBodyFrame};')();
 const clothes=new Function(wear+';return paintDinoWardrobeLayer;')();
 const sizing=new Function(sizes+';return {rexWorldScale,rexBagPreviewBounds};')();
 const cvs=(w,h)=>Object.assign(document.createElement('canvas'),{width:w,height:h});
 const stages=['Bebé','Joven','Adulto','Anciano'],ids=['winter_coat','wool_hat'],out=[];
 const check=(ctx,x,y)=>{const d=ctx.getImageData(x,y,160,144).data;let count=0,edge=0;
 for(let j=0;j<144;j++)for(let i=0;i<160;i++)if(d[(j*160+i)*4+3]>16){count++;if(!i||i===159||!j||j===143)edge++;}
 return {count,edge};};
 for(const a of images){
 const stage=stages[a.age],scale=sizing.rexWorldScale(stage),base=cvs(960,2016),ctx=base.getContext('2d',{willReadFrequently:true});
 paint(ctx,await load(a.src),{stage,variant:a.sex,skin:'#378655',scale});
 const sheet=cvs(960,2016),sc=sheet.getContext('2d');sc.drawImage(base,0,0);
 const report={age:a.age,sex:a.sex,scale,layers:[]};
 for(const id of ids){
 const layer=cvs(960,2016),lc=layer.getContext('2d',{willReadFrequently:true}),baseFlags=[];
 for(let n=0;n<84;n++){const x=n%6*160,y=Math.floor(n/6)*144;lc.drawImage(clothes(base,ctx.getImageData(x,y,160,144).data,id,n,{age:a.age,painted:true,madePoses:true,x,y}),x,y);
 const f=check(lc,x,y);if(!f.count||f.edge)baseFlags.push({n,...f});}
 sc.drawImage(layer,0,0);
 const count=Object.values(motor.DINO_BODY_FRAMES).reduce((sum,arr)=>sum+arr.length,0);
 const extra=cvs(960,Math.ceil(count/6)*144),ec=extra.getContext('2d',{willReadFrequently:true}),bodyFlags=[];
 let n=0;for(const [name,arr] of Object.entries(motor.DINO_BODY_FRAMES))for(const desc of arr){
 if(/^(?:scoot|cycle|moto)-/.test(name))motor.paintMountedDinoFrame(ec,layer,n,desc,name,true,a.age);
 else motor.paintDinoBodyFrame(ec,layer,n,desc,160,144);
 const f=check(ec,n%6*160,Math.floor(n/6)*144);if(!f.count||f.edge)bodyFlags.push({n,name,...f});n++;}
 report.layers.push({id,base:84,body:n,baseFlags,bodyFlags,preview:extra.toDataURL('image/png')});
 }
 report.preview=sheet.toDataURL('image/png');
 const b=sizing.rexBagPreviewBounds(76,2,168,151,stage);
 report.previewFits=b.x>=0&&b.y>=0&&b.x+b.width<=320&&b.y+b.height<=154;
 report.soleAligned=Math.abs(b.y+b.height*132/144-(2+151*132/144))<1e-8;
 out.push(report);
 }
 return out;
 },{runtime,body,wear,sizes,images,pose});
 const dir='rex-backpack-report';await mkdir(dir,{recursive:true});
 for(const r of results){const key=r.age+'-'+r.sex;await writeFile(dir+'/'+key+'-dressed.png',Buffer.from(r.preview.split(',')[1],'base64'));delete r.preview;
 for(const layer of r.layers){await writeFile(dir+'/'+key+'-'+layer.id+'-body.png',Buffer.from(layer.preview.split(',')[1],'base64'));delete layer.preview;}}
 await writeFile(dir+'/report.json',JSON.stringify({status:'manual-visual-review-required',variants:results},null,2));
 console.log(JSON.stringify(results.map(r=>({age:r.age,sex:r.sex,previewFits:r.previewFits,soleAligned:r.soleAligned,layers:r.layers.map(l=>({id:l.id,base:l.base,body:l.body,flags:l.baseFlags.length+l.bodyFlags.length}))})),null,2));
 if(results.length!==8||results.some(r=>!r.previewFits||!r.soleAligned||r.layers.some(l=>l.base!==84||l.body!==74)))throw Error('Backpack geometry mismatch');
}finally{await browser.close();}
