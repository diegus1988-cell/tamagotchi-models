// Server-only assignment. The body and ordinary HTTP headers do not pick a public world.
function dinomundoCountryCode(request){
 const code=typeof request?.cf?.country==='string'?request.cf.country.trim().toUpperCase():'';
 return /^[A-Z]{2}$/.test(code)&&!['XX','ZZ','EU','AP'].includes(code)?code:null;
}
function dinomundoCountryRoom(request){return 'world:country:'+(dinomundoCountryCode(request)||'INT');}
function dinomundoIsCountryRoom(room){
 return typeof room==='string'&&/^world:country:(?:[A-Z]{2}|INT)$/.test(room);
}
function dinomundoRoomCountry(room){
 if(!dinomundoIsCountryRoom(room))return null;
 const suffix=room.slice('world:country:'.length);
 return suffix==='INT'?null:suffix;
}
function dinomundoRouteSignedRoom(signedRoom,request){
 // Tickets signed just before rollout used the legacy common room.
 if(!signedRoom||signedRoom==='world:dinomundo')return dinomundoCountryRoom(request);
 return dinomundoIsCountryRoom(signedRoom)||/^plot:[0-9]+$/.test(signedRoom)?signedRoom:null;
}
