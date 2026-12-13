/** Public-only CapuRex entry. It forwards only explicit game routes to the existing authenticated engine. */
const GAME='https://tamagotchi-3d.lalibertadmovil.workers.dev';
const transparent=new Set(['/capurex.webmanifest','/art/brand/capurex-192.png','/art/brand/capurex-512.png','/art/brand/capurex-logo.jpg','/api/game/bot-launch']);
const alias=new Set(['/','/acceso','/acceso/','/instalar']);
const boot=new Set(['/jugar','/jugar/','/game','/index.html']);
const flags=['plaza','inbox','chat','private'];
const playStatic=new Set(["/styles.css","/src/game.js","/vendor/phaser.min.js","/art/neighbors/caminos-91.webp","/art/neighbors/manada-93.webp","/art/neighbors/manada-nube-94.webp","/art/neighbors/voladores-95.webp"]);
const playApi=new Set(["/api/care/help","/api/care/request","/api/care/requests","/api/chat","/api/chat/history","/api/festivals/calendar","/api/friends","/api/friends/search","/api/game/daily","/api/game/meal","/api/game/save-transfer","/api/gift","/api/live","/api/live-ticket","/api/meet/visit","/api/online-count","/api/online/meet","/api/online/players","/api/pet/snapshot","/api/plot/activity","/api/plot/note","/api/setup","/api/state","/api/plot/notes","/api/social/events","/api/shelter-shop","/api/shelter-shop/history","/api/shelter-shop/invoice","/api/social/bonds","/api/social/care-friend","/api/social/chat-alerts","/api/social/effects","/api/social/family","/api/social/inbox","/api/social/private-inbox","/api/social/settings","/api/social/tomato-gift","/api/visit","/api/wallet","/api/wallet/claim-legacy","/api/wallet/convert-medals","/api/wallet/earn","/api/world/neighborhood","/api/world/neighborhood/action","/api/world/weather"]);
function capurexHeaders(headers){
 const h=new Headers(headers);
 for(const suffix of ['build','engine']){
  const old='x-tamagotchi-'+suffix,value=h.get(old);
  if(value){h.set('x-capurex-'+suffix,value);h.delete(old);}
 }
 return h;
}
const redirect=location=>new Response(null,{status:302,headers:{location,'cache-control':'no-store','referrer-policy':'no-referrer'}});
export default {
 async fetch(request,env){
  const u=new URL(request.url),path=u.pathname;
  if(['/api/capurex/shared-progress','/api/capurex/single-save','/api/capurex/single-save-ready','/api/capurex/save-mode','/cuenta-web','/cuenta-web/vincular','/cuenta-web/confirmar','/cuenta-web/salir'].includes(path)){
   try{
    const reply=await env.GAME.fetch(new Request(new URL(path+u.search,GAME),request,{redirect:'manual'}));
    return new Response(reply.body,{status:reply.status,headers:capurexHeaders(reply.headers)});
   }catch(_){return new Response('No se pudo abrir la cuenta.',{status:503,headers:{'cache-control':'no-store'}});}
  }

  if(path==='/recuperar'&&request.method==='GET')return redirect(GAME+'/ir-a-telegram?recuperar=1');
  if((path==='/play'||playStatic.has(path))&&request.method==='GET'||playApi.has(path)&&['GET','POST'].includes(request.method)){
   try{
    const target=new URL((path==='/play'?'/jugar':path)+u.search,GAME);
    const result=await env.GAME.fetch(new Request(target,request));
    if(result.status===101)return result;
    return new Response(result.body,{status:result.status,headers:capurexHeaders(result.headers)});
   }catch(_){return new Response('No se pudo abrir CapuRex. Inténtalo de nuevo.',{status:503,headers:{'cache-control':'no-store'}});}
  }
  if(!['GET','HEAD'].includes(request.method))return new Response('Método no permitido',{status:405,headers:{allow:'GET, HEAD'}});
  if(boot.has(path)){
   // Keep the original origin so returning standalone players keep local saves.
   const target=new URL('/jugar',GAME);
   for(const flag of flags)if(u.searchParams.get(flag)==='1')target.searchParams.set(flag,'1');
   return redirect(target.href);
  }
  if(['/invitar','/ir-a-telegram','/telegram','/plaza'].includes(path)){
   let target=null;
   try{
    const live=await env.GAME.fetch(new Request(GAME+'/api/game/bot-launch'));
    const data=live.ok?await live.json():null;
    if(/^https:\/\/t\.me\/[a-zA-Z0-9_]{5,32}\?start=(?:capurex|dinomundo)$/.test(data?.url||'')){
     target=new URL(data.url);target.searchParams.set('start',path==='/plaza'?'plaza':'capurex');
    }
   }catch(_){}
   if(target)return redirect(target.href);
   return redirect(GAME+'/ir-a-telegram'+(path==='/plaza'?'?plaza=1':''));
  }
  if(alias.has(path)||transparent.has(path)){
   try{
    const upstream=await env.GAME.fetch(new Request(new URL(alias.has(path)?'/acceso':path,GAME)));
    const headers=capurexHeaders(upstream.headers);
    headers.delete('set-cookie');headers.set('x-content-type-options','nosniff');
    const body=request.method==='HEAD'?null:upstream.body;
    if(!body)void upstream.body?.cancel().catch(()=>{});
    return new Response(body,{status:upstream.status,headers});
   }catch(_){return new Response('No se pudo abrir CapuRex. Inténtalo de nuevo.',{status:503,headers:{'cache-control':'no-store'}});}
  }
  return new Response('No encontrado',{status:404});
 }
};
