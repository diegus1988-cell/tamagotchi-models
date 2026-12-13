const a=require('node:assert/strict');
(async()=>{
 const {default:worker}=await import('../worker-addons/capurex-access.mjs');
 const calls=[],env={GAME:{fetch:async r=>{const url=new URL(r.url);calls.push(url.pathname);return url.pathname==='/api/game/bot-launch'?Response.json({url:'https://t.me/Fixture_CapuRex_bot?start=capurex'}):new Response('<title>CapuRex</title>',{headers:{'content-type':'text/html','x-tamagotchi-build':'fixture'}});}}};
 const open=(p,method='GET',e=env)=>worker.fetch(new Request('https://capurex.example.test'+p,{method}),e);
 const main=await open('/');a.equal(main.status,200);a.equal(main.headers.get('x-capurex-build'),'fixture');a.equal(main.headers.get('x-tamagotchi-build'),null);a.match(await main.text(),/CapuRex/);a.equal(calls[0],'/acceso');
 a.equal((await open('/invitar')).headers.get('location'),'https://t.me/Fixture_CapuRex_bot?start=capurex');
 a.equal((await open('/plaza')).headers.get('location'),'https://t.me/Fixture_CapuRex_bot?start=plaza');
 const old=(await open('/game?url=https://evil.invalid&chat=1&private=1')).headers.get('location');
 a.match(old,/^https:\/\/tamagotchi-3d\.[\w.]+\/jugar\?chat=1&private=1$/);
 for(const p of ['/telegram/webhook','/telegram/capurex','/api/game/bot-cutover','/anything'])a.equal((await open(p)).status,404);
 a.equal((await open('/telegram/webhook','POST')).status,405);
 a.equal((await open('/play?capurex=1')).status,200);a.equal(calls.at(-1),'/jugar');
 const untrusted={GAME:{fetch:async()=>Response.json({url:'https://evil.invalid/'})}};
 a.match((await open('/plaza','GET',untrusted)).headers.get('location'),/\/ir-a-telegram\?plaza=1$/);
 console.log('Acceso, invitación, plaza, partida antigua, y rutas privadas no expuestas.');
})().catch(err=>{console.error(err);process.exit(1);});
