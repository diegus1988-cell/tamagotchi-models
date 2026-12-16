import {readFileSync} from 'node:fs';
function auditBag(source){
 const extract=(a,b)=>{const i=source.indexOf(a),j=source.indexOf(b,i+a.length);if(i<0||j<0)throw Error('Missing source anchor '+a);return source.slice(i,j);};
 const code=[
 extract('const ROOM_CATALOG=','const ROOM_PAINT='),
 extract('const ROOM_LIMITS=','function visibleRoomFurnitureY('),
 extract('function confineRoomFurniture(','const ROOM_PICTURE='),
 extract('const DINO_SHOP_PACKS=','function nurseryCosmeticsActive('),
 extract('const DINO_WARDROBE=','function dinoWardrobeEquipped('),
 extract('const REX_WORLD_SCALE=','function ageInfo('),
 extract('function rexNurseryCanvasBounds(','function drawDinoNursery('),
 extract('function rexBagPreviewBounds(','function paintDinoWardrobePreview('),
 extract('function rexMealApplePosition(','function petFaceWorld(')
 ].join('\n');
 return new Function(code+`
 const stages=['Bebé','Joven','Adulto','Anciano'],sexes=['macho','hembra'],furniture=Object.keys(ROOM_CATALOG);
 const groups=[DINO_SHOP_PACKS,DINO_SHOP_VEHICLES,LUXURY_SHELTERS,Object.fromEntries(Object.entries(SHELTER_DECOR).filter(([k,v])=>v.paid)),DINO_NURSERY_COSMETICS,DINO_WARDROBE,{house_sign:true}];
 const sku=groups.flatMap(Object.keys),n=Object.keys(DINO_NURSERY_COSMETICS),b=rexNurseryCanvasBounds();
 const checks={
 uniqueCatalog:new Set(sku).size===sku.length,
 nurseryAll:readNurseryCosmetics(n).length===4,
 nurseryInvalid:readNurseryCosmetics([...n,n[0],'invalid',null]).length===4,
 wardrobeBoth:Object.keys(readDinoWardrobe({wool_hat:true,winter_coat:true,other:true})).length===2,
 wardrobeRemove:Object.keys(readDinoWardrobe({wool_hat:false})).length===0,
 nestBounds:b.cx>=65&&b.width-b.cx>=71&&b.cy>=72&&b.height-b.cy>=21,
 allFurniture:furniture.every(k=>{const p=confineRoomFurniture(k,ROOM_CATALOG[k][3],ROOM_CATALOG[k][4]);return Number.isFinite(p.x)&&Number.isFinite(p.y)&&JSON.stringify(p)===JSON.stringify(confineRoomFurniture(k,p.x,p.y))}),
 allVariants:stages.every(stage=>sexes.every(sex=>{const p=rexBagPreviewBounds(76,0,168,151,stage);return p.width>0&&p.width<=168&&Math.abs((p.y+p.height*132/144)-151*132/144)<.00001})),
 mealBothDirections:stages.every(stage=>[-1,1].every(face=>{const scale=rexWorldScale(stage),mouth={x:100,y:50,face};const start=rexMealApplePosition(mouth,120,scale,0),end=rexMealApplePosition(mouth,120,scale,280);return Math.abs(start.x-(100+face*17*scale))<.00001&&Math.abs(end.x-(100+face*4*scale))<.00001&&Math.abs(end.y-(50+3*scale))<.00001}))
 };return {checks,catalogEntries:sku.length,furniture:furniture.length,variants:stages.length*sexes.length};`)();
}
const report=auditBag(readFileSync(new URL('../src/game.js',import.meta.url),'utf8'));console.log(report);if(Object.values(report.checks).some(v=>!v))process.exitCode=1;
