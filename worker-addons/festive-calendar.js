// Adapted national-date facts generated offline with Vacanza holidays (MIT).
// No remote request includes a player's location; only a public artifact is fetched.
let dinoNationalCalendar=null,dinoNationalPending=null;
async function dinoReadNationalCalendar(repo){
 if(dinoNationalCalendar)return dinoNationalCalendar;
 if(!dinoNationalPending)dinoNationalPending=(async()=>{
  const response=await fetch(repo+'art/calendars/national-2026-2030.json.gz',{cf:{cacheTtl:86400,cacheEverything:true}});
  if(!response.ok||!response.body)throw Error('Holiday artifact unavailable');
  const data=await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).json();
  if(!data?.countries||data.first!==2026||data.last!==2030)throw Error('Holiday artifact invalid');
  dinoNationalCalendar=data;return data;
 })().finally(()=>{dinoNationalPending=null;});
 return dinoNationalPending;
}
function dinoCalendarLocalDate(zone,stamp){
 const get=tz=>Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:tz,calendar:'gregory',numberingSystem:'latn',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(stamp).map(({type,value})=>[type,value]));
 let p;try{p=get(zone);}catch(_){p=get('UTC');}
 return p.year+'-'+p.month+'-'+p.day;
}
async function dinoFestivalCalendar(req,repo){
 const country=dinomundoCountryCode(req),now=Date.now();
 let calendar=null;
 try{if(country)calendar=await dinoReadNationalCalendar(repo);}catch(_){}
 const row=calendar?.countries?.[country]??null,timeZone=row?.[0]??'UTC',date=dinoCalendarLocalDate(timeZone,now),year=Number(date.slice(0,4));
 const national=[];
 if(row)for(const y of [year-1,year,year+1])for(const entry of row[1]?.[y]??[]){
  const mmdd=String(entry[0]).padStart(4,'0'),md=mmdd.slice(0,2)+'-'+mmdd.slice(2);
  national.push({date:y+'-'+md,name:entry[1],kind:'public'});
 }
 return new Response(JSON.stringify({version:1,serverNow:now,country,timeZone,date,national,coverage:Boolean(row?.[1]?.[year]),first:calendar?.first??null,last:calendar?.last??null,source:'Vacanza Holidays · festivos públicos de ámbito nacional'}),{headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'}});
}
