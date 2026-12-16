import {readFileSync} from 'node:fs';
const s=readFileSync(new URL('../src/game.js',import.meta.url),'utf8');
const a=s.indexOf('const DINO_NURSERY_COSMETICS='),b=s.indexOf('function equipNurseryCosmetic(',a);if(a<0||b<0)throw Error('Missing nursery functions');
const checks=new Function("let shelterAppearance={nursery:['nursery_quilt','nursery_lamp','nursery_mobile','nursery_plush']};const ownsShelterProduct=id=>id!=='nursery_lamp';\n"+s.slice(a,b)+"\nconst ids=Object.keys(DINO_NURSERY_COSMETICS);const checks={fourItems:ids.length===4,unique:readNurseryCosmetics([ids[0],ids[0],ids[1]]).length===2,invalidRejected:readNurseryCosmetics(['unknown',null,42]).length===0,missingSafe:readNurseryCosmetics(null).length===0,ownedOnly:nurseryCosmeticsActive().length===3,sourcePreserved:shelterAppearance.nursery.length===4};return checks;")();
console.log(checks);if(Object.values(checks).some(v=>!v))process.exitCode=1;
