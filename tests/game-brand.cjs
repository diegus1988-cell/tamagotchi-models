const assert=require('node:assert/strict'),fs=require('node:fs');
const home=fs.readFileSync('index.html','utf8'),shortcut=fs.readFileSync('acceso.html','utf8'),client=fs.readFileSync('src/game.js','utf8');
for(const s of [home,shortcut,client])assert.doesNotMatch(s,/\b(?:Dinomundo|DINOMUNDO|Dino Mundo)\b/);
assert.match(home,/<title>Tamagotchi<\/title>/);
assert.match(shortcut,/<meta name="apple-mobile-web-app-title" content="Tamagotchi">/);
assert.match(shortcut,/t\.me\/Tamagotchi3D_bot\?start=dinomundo/);
assert.match(client,/const SAVE_KEY='dinomundo-save-v5'/);
assert.match(client,/WORLD_LIVE_REQUEST='world:dinomundo'/);
console.log('✓ Nombre Tamagotchi en la bienvenida, el acceso y el juego; no cambian enlaces, partidas ni salas.');
