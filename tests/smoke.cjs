// Run from a checkout with Node.js. No CDN, credentials or database.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const html = read('index.html');
const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
assert.equal(new Set(ids).size, ids.length, 'Duplicate HTML id');
for (const file of ['config.js','app.js','style.css','manifest.webmanifest']) {
  assert.ok(html.includes(file), file);
  assert.ok(read(file).trim());
}
const manifest = JSON.parse(read('manifest.webmanifest'));
assert.equal(manifest.start_url, './');
for (const {src} of manifest.icons) assert.ok(fs.existsSync(path.join(root, src)), src);
const stub = {addEventListener() {}};
const context = vm.createContext({
  window: {}, document: {...stub, getElementById(id) {
    assert.ok(ids.includes(id), 'Missing #' + id);
    return stub;
  }}
});
const run = code => vm.runInContext(code, context);
run(read('config.js'));
const source = read('app.js');
const offline = source.replace(/^init\(\)\.catch\([\s\S]*?^\);/m, '');
assert.notEqual(offline, source, 'Review offline bootstrap after init changes');
run(offline);
assert.equal(run('dateKey("2026-12-27T21:00:00Z")'), '2026-12-28');
for (const phase of ['waiting','first','break','closed']) {
  assert.equal(context.canPredict({status:'live', prediction_phase:phase}), phase !== 'closed');
}
for (const status of ['finished','postponed','cancelled']) {
  assert.equal(context.canPredict({status, prediction_phase:'first'}), false);
}
run('state.predictions.set(5,{edited:true})');
assert.equal(context.lockControls(5), true);
assert.equal(run('pickMethod("so")'), 'ot');
assert.equal(run('pickMethod("reg")'), 'reg');
const match = {status:'finished',finish_type:'so'};
const reason = (points, finish_type) => context.pointsReason({points,finish_type,match});
assert.equal(reason(0,'reg'), 'Не угадал');
const explain = (points,h,a,finish_type='reg') => context.pointsReason({
  points,home_score:h,away_score:a,finish_type,match:{...match,home_score:3,away_score:1,finish_type:'reg'}
});
assert.match(explain(6,4,1),/одну шайбу · способ/);
assert.match(explain(5,2,0),/разница шайб · способ/);
assert.match(explain(5,4,1,'ot'),/одну шайбу/);
assert.equal(explain(4,2,0,'ot'),'Победитель · разница шайб');
assert.equal(explain(4,5,2),'Победитель · способ завершения');
assert.equal(explain(4,4,0,'ot'),'Победитель · ошибка в две шайбы');
assert.equal(explain(4,5,1,'ot'),'Победитель · шайбы одной команды');
assert.equal(explain(5,5,1),'Победитель · шайбы одной команды · способ завершения');
for (const points of [1,3,4,8,10]) assert.ok(reason(points,'reg'));
run('state.matches = [{id:1,home_team_id:7,away_team_id:1,start_at:"2026-12-01",status:"finished",home_score:0,away_score:2}]; state.historyRows = [...state.matches]');
const next = {id:2,home_team_id:1,away_team_id:7,start_at:'2026-12-28'};
assert.equal(context.headToHead(next).length, 1);
assert.equal(context.headToHead({...next,away_team_id:2}).length, 0);
console.log('OK: HTML, manifest, Moscow time, phases, edits, reasons, head-to-head');

const icon = html.match(/rel="apple-touch-icon"[^>]+href="([^"]+)"/)[1];
const png = fs.readFileSync(path.join(root, icon));
assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [180,180]);
const minute = 60000;
const live = {status:'live',start_at:new Date(0),live:{observed_at:new Date(minute)}};
assert.equal(context.syncWarning([live], 3.5*minute), '');
assert.ok(context.syncWarning([live], 4*minute));
assert.equal(context.recentScore(live, 16*minute), null);
assert.equal(context.syncWarning([{...live,status:'finished'}], 20*minute), '');

// Complete a pending refresh after a successful save.
run(`(async () => {
  state.user = state.profile = {id:42,username:'Test'};
  state.tab = 'schedule';
  state.matches = [{id:8,status:'scheduled',start_at:new Date(Date.now()+60000)}];
  state.drafts.set(8,{home:3,away:2,method:'reg'});
  let calls = 0;
  let finish;
  state.db = {rpc(name) {
    if (name === 'game_save') calls++;
    if (name === 'game_save') return {data:{match_id:8,home_score:3,away_score:2,finish_type:'reg'}};
    return {order:()=>({range:()=>new Promise(resolve=>{finish=resolve})})};
  }};
  syncCard = () => {};
  const pending = loadUserData();
  await Promise.all([savePrediction(8),savePrediction(8)]);
  await savePrediction(8);
  if (calls !== 1) throw Error("Duplicate submission");
  finish({data:[]});
  await pending;
  return state.predictions.get(8)?.home_score;
})()`).then(score => assert.equal(score, 3)).catch(error => {
  console.error(error);
  process.exitCode = 1;
});

assert.match(context.deadlineLabel({prediction_phase:"break"}), /перерыв/);
assert.match(context.deadlineLabel({prediction_phase:"first"}), /1-й период/);
assert.match(context.deadlineLabel({start_at:new Date(60000)},0), /1 мин/);
const history = [1,2,3,4].map(id=>({id,status:'finished',start_at:'2026-12-0'+id+'T18:00:00Z',home_score:3,away_score:2}));
const sample = [10,6,0,8].map((points,i)=>({match_id:i+1,home_score:i===2?1:3,away_score:2,points}));
run('state.matches = '+JSON.stringify(history));
const stats = context.records([...sample].reverse());
assert.deepEqual([stats.streak,stats.best,stats.perfect],[1,2,1]);
const duel = context.dailyDuel(sample,[{match_id:1,points:10},{match_id:3,points:10}]);
assert.deepEqual(Array.from(duel,d=>d.gap),[0,6,-4,4]);
assert.equal(duel[1].b,null);
assert.equal(duel[2].a,0);
const daysAcrossYear = [
  {day:'2026-12-27',a:2,b:null,gap:2},
  {day:'2026-12-28',a:null,b:0,gap:2},
  {day:'2027-01-01',a:3,b:7,gap:-2},
  {day:'2027-01-03',a:2,b:0,gap:0},
  {day:'2027-01-04',a:0,b:null,gap:0}
];
const totals = mode => Array.from(context.groupDuel(daysAcrossYear,mode),g=>[g.start,g.a,g.b,g.gap]);
assert.deepEqual(totals('week'),[['2026-12-21',2,null,2],['2026-12-28',5,7,0],['2027-01-04',0,null,0]]);
assert.deepEqual(totals('month'),[['2026-12-01',2,0,2],['2027-01-01',5,7,0]]);

run('state.matches = [{id:88,status:"scheduled",start_at:new Date(Date.now()+60000)}]; state.predictions.set(88,{edited:false})');
assert.equal(context.lockControls(88),true);
run('state.matches[0].status="live"; state.matches[0].prediction_phase="first"');
assert.equal(context.lockControls(88),true);
run('state.predictions.delete(88)');
assert.equal(context.lockControls(88),false);
run(`
  const games=[{id:801},{id:802}];
  skGames.set("khl.407.players.1.801",[[7,33,"А","forward",1,1,2,0]]);
  skGames.set("khl.407.players.1.802",[[1,33,"А","forward",0,2,null,2],[1,77,"Б","defensemen",0,0,1,0]]);
  const leaders=skRank(games,0,"","pts");
  if(leaders.length!==2||leaders[0].pts!==4||leaders[0].shots!==null||leaders[0].teams.size!==2||
     skRank(games,7,"forward","pts")[0].gp!==1||skRank(games,1,"defensemen","g")[0].name!=="Б")throw Error("player split");
`);
