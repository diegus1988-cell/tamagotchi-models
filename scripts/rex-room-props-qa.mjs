import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../src/game.js',import.meta.url),'utf8');
const a=src.indexOf('function chooseRexRoomPropSlot('),b=src.indexOf('function rexRoomPropSlots(',a);
if(a<0||b<0)throw Error('Missing floor slot helper');
const checks=new Function(src.slice(a,b)+ "\nconst floor=400,obs=[{x:1449,y:400,halfWidth:65,halfHeight:25}];\nconst before=JSON.stringify(obs),x=chooseRexRoomPropSlot(1449,65,floor,obs);\nconst checks={clearPreferred:chooseRexRoomPropSlot(1449,65,floor,[])===1449,avoidsFurniture:Math.abs(x-1449)>=137,doesNotMutate:before===JSON.stringify(obs),bounded:[-999,99999].every(n=>{const x=chooseRexRoomPropSlot(n,65,floor,[]);return x>=1395&&x<=1805}),ignoresHighWall:chooseRexRoomPropSlot(1449,65,floor,[{...obs[0],y:200}])===1449,deterministic:x===chooseRexRoomPropSlot(1449,65,floor,obs),crowdedFinite:Number.isFinite(chooseRexRoomPropSlot(1449,65,floor,[{x:1600,y:400,halfWidth:300,halfHeight:30}]))};\nreturn checks;")();
console.log(checks);if(Object.values(checks).some(v=>!v))process.exitCode=1;
