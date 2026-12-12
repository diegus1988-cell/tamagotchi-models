const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const game=fs.readFileSync('src/game.js','utf8'),html=fs.readFileSync('index.html','utf8');
const constants=game.slice(game.indexOf('const WORLD_W ='),game.indexOf('loadProgress();',game.indexOf('const WORLD_W =')));
const helpers=vm.runInNewContext(constants+'\n({OUTDOOR_SPAWN_Y,outdoorSpawnX,changeDepth})');
assert.ok(helpers.OUTDOOR_SPAWN_Y+60*1.22*1.05<440,'largest Dino spawns above the floor');
for(const [x,want] of [[110,110],[3920,3870],[4190,4360],[7000,7000]])assert.equal(helpers.outdoorSpawnX(x),want);
let n=0;const obj={depth:4,setDepth(depth){n++;this.depth=depth;}};
for(let i=0;i<60;i++)helpers.changeDepth(obj,4.1);
assert.equal(n,1,'unchanged layers must not reorder the scene');
const update=game.slice(game.indexOf(' update(time,delta){'),game.indexOf('const config='));
assert.ok(!update.includes('player.setScale('),'physics must not resize Dino on every frame');
const toolbar=html.slice(html.indexOf('id="actionToolbar"'),html.indexOf('</main>'));
for(const id of ['skate','map','home','eat','drink','rest','wash','play','ball','chooseShelter','homeDecorToggle','weather','visit','joke','prank','challenge','acceptChallenge','chat','petChat','social','npcPlay','npcTomato','npcTease'])assert.equal((toolbar.match(new RegExp('id="'+id+'"','g'))||[]).length,1,id+' retained');
assert.ok(!toolbar.includes('id="jumpMotion"'),'automatic jumping has no dedicated button');
console.log('✓ Apoyo seguro, profundidad sin reordenar y todos los botones conservados.');

assert.ok(!html.includes('id="moreActions"'));
for(const [group,id] of [['care','careActions'],['shelter','refugeActions'],['social','socialActions']]) {
 assert.match(toolbar,new RegExp('data-action-tab="'+group+'" aria-expanded="false" aria-controls="'+id+'"'));
 assert.match(toolbar,new RegExp('id="'+id+'" data-action-group="'+group+'"[^>]+ hidden'));
}

for(const title of ['Cuidado','Refugio','Social'])assert.ok(toolbar.includes('class="action-heading" aria-hidden="true">'+title));
assert.match(game,/drawer\.hidden=!room&&!selected/,'the room lists all categories without opening a tab');

assert.match(game,/group\|\|'care'/,'care shortcuts open by default outdoors');
