
"use strict";

const CONFIG = window.KHL_CONFIG;
const $ = id => document.getElementById(id);

const state = {
  db: null,
  user: null,
  profile: null,
  teams: new Map(),
  stats: new Map(),
  matches: [],
  predictions: new Map(),
  drafts: new Map(),
  conference: "west",
  predictionDate: null,
  tab: "predictions",
  busy: false,
  rivalsVersion: 0,
  historyRows: null,
  historyLoading: false,
  historyFailed: false,
  openRivals: new Set(),
  picksRevision: 0,
  saving: new Set(),
  newPoints: new Set(),
  seenScores: new Map(),
  leaderIds: null,
  pointsLoadedFor: null
};

const RESULT_METHODS = {
  reg: "Основное время",
  ot: "Овертайм",
  so: "Буллиты"
};
const METHODS = {reg:"Основное время", ot:"Дополнительное время"};
const pickMethod = type => type === "so" ? "ot" : type;

const STATUS = {
  scheduled: "Предстоящий",
  live: "В процессе",
  finished: "Завершён",
  postponed: "Перенесён",
  cancelled: "Отменён"
};

// Безопасный вывод текста

function esc(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    c => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[c]
  );
}

function safeLogo(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

function notice(message, error = false) {
  $("notice").textContent = message;
  $("notice").classList.toggle("error", error);
  $("notice").hidden = !message;
}

function empty(message) {
  return `<div class="empty">${esc(message)}</div>`;
}

const dayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone:CONFIG.TIMEZONE, year:"numeric", month:"2-digit", day:"2-digit"
});
const labelFormat = new Intl.DateTimeFormat("ru-RU", {
  timeZone:CONFIG.TIMEZONE, day:"numeric", month:"long", weekday:"long"
});
const clockFormat = new Intl.DateTimeFormat("ru-RU", {
  timeZone:CONFIG.TIMEZONE, hour:"2-digit", minute:"2-digit"
});
const matchDates = new Map();
function dateKey(value = new Date()) {
  const cacheable = typeof value === "string";
  if (cacheable && matchDates.has(value)) return matchDates.get(value);
  const parts = dayFormat.formatToParts(new Date(value));
  const get = type => parts.find(p=>p.type === type).value;
  const key = [get("year"),get("month"),get("day")].join("-");
  if (cacheable) {
    if (matchDates.size >= 2048) matchDates.clear();
    matchDates.set(value,key);
  }
  return key;
}

function dateLabel(value) { return labelFormat.format(new Date(value)); }
function timeLabel(value) { return clockFormat.format(new Date(value)); }

// Share pending reads only. A later refresh must always see fresh scores.
const pendingReads = new Map();
function sharedRead(key, load) {
  if (!pendingReads.has(key)) {
    pendingReads.set(key,load().finally(()=>pendingReads.delete(key)));
  }
  return pendingReads.get(key);
}

function playerPicks(user, player) {
  return sharedRead("picks:"+user.id+":"+player, () =>
    readAll(()=>state.db.rpc("game_picks",{nick:user.username,player}).order("match_id")));
}

function canPredict(match) {
  if (!["scheduled","live"].includes(match.status) || match.prediction_phase === "closed") return false;
  if (match.status === "scheduled" && Date.parse(match.start_at)>Date.now()) return true;
  // The server verifies the current period again on each live submission.
  return ["first","break","waiting"].includes(match.prediction_phase) ||
    (!match.prediction_phase && Date.now()-Date.parse(match.start_at)<90000);
}

function lockControls(id) {
  return state.saving.has(id) || state.predictions.has(id);
}

function displayStatus(match) {
  if (match.status === "live" && match.prediction_phase === "first") return "1-й период";
  if (match.status === "live" && match.prediction_phase === "break") return "Первый перерыв";
  if (
    match.status === "scheduled" &&
    Date.parse(match.start_at) <= Date.now()
  ) {
    return "Ожидается обновление";
  }

  return STATUS[match.status] || "Неизвестный статус";
}

// Загрузка данных

async function readAll(query) {
  const rows = [];
  const pageSize = 500;

  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await query()
      .range(offset, offset + pageSize - 1);

    if (error) throw error;

    rows.push(...data);

    if (data.length < pageSize) return rows;
  }
}

async function loadPublicData() {

  const [teams, stats, matches, liveScores] = await Promise.all([

    readAll(() => state.db
      .from("teams")
      .select("*")
      .order("id")),

    readAll(() => state.db
      .from("team_stats")
      .select("*")
      .eq("season", CONFIG.SEASON)
      .order("team_id")),

    readAll(() => state.db
      .from("matches")
      .select("*")
      .eq("season", CONFIG.SEASON)
      .order("start_at")
      .order("id")),
    readAll(() => state.db.from("live_scores").select("*").order("match_id"))

  ]);

  state.teams = new Map(
    teams.map(t => [Number(t.id), t])
  );

  state.stats = new Map(
    stats.map(t => [Number(t.team_id), t])
  );

  const liveByMatch = new Map(liveScores.map(row => [Number(row.match_id), row]));
  state.matches = matches.map(match => ({...match, live: liveByMatch.get(Number(match.id))}));

  state.scheduleLoaded = true;
  updateTeamFilter();
}

async function loadUserData() {

  const userId = state.user?.id;

  if (!userId) {
    state.profile = null;
    state.predictions.clear();
    return;
  }

  const revision = ++state.picksRevision;
  const predictions = await readAll(() => state.db.rpc("game_picks", {
    nick:state.user.username, player:userId
  }).order("match_id"));
  if (state.user?.id !== userId || revision !== state.picksRevision) return;
  state.profile = state.user;
  for (const p of predictions) {
    const id = Number(p.match_id);
    const draft = state.drafts.get(id);
    if (draft) state.drafts.delete(id);
  }
  if (state.pointsLoadedFor === userId) {
    for (const p of predictions) {
      const old = state.predictions.get(Number(p.match_id));
      if (old && old.points == null && Number(p.points) > 0) state.newPoints.add(Number(p.match_id));
    }
  }
  state.pointsLoadedFor = userId;
  state.predictions = new Map(
    predictions.map(p => [Number(p.match_id), p])
  );
}

function recentScore(match, now = Date.now()) {
  const age = now - Date.parse(match.live?.observed_at);
  return match.status !== "finished" && age >= -60000 && age < 15 * 60000 ? match.live : null;
}

function syncWarning(matches, now = Date.now()) {
  const delayed = matches.some(m => m.status === "live" &&
    now - Date.parse(m.start_at) > 3 * 60000 &&
    !(now - Date.parse(m.live?.observed_at) < 3 * 60000 && recentScore(m, now)));
  return delayed ? "Обновление LIVE задерживается. Счёт может быть устаревшим." : "";
}

let restoreNick = null;
async function refresh() {

  if (!state.db || state.busy) return;

  state.busy = true;

  try {
    await loadPublicData();
    if (restoreNick && !state.user) {
      const nick = restoreNick;
      const user = await loginByNick(nick);
      if (restoreNick === nick && !state.user) {
        state.user = user;
        restoreNick = null;
      }
    }
    await loadUserData();
    await renderCurrentTab();
    notice(syncWarning(state.matches));
  } catch (error) {
    if (!state.scheduleLoaded) $("prediction-count").textContent = "Ожидаем соединения…";
    else if (state.tab === "predictions" && !state.user) renderPredictions();
    notice("Не удалось загрузить данные. Проверь подключение. Повторим автоматически.", true);
  } finally {
    state.busy = false;
  }
}

// Команды и форма

function formDots(teamId) {

  const form = state.stats.get(Number(teamId))?.last5 || [];

  return `<div class="form-dots">${
    form.map(game => {
      const win = game.result === "W";
      const label = [
        game.date,
        game.opponent,
        "Счёт хозяева:гости " + game.score,
        win ? "Победа" : "Поражение"
      ].join(" · ");

      return `<span class="dot ${win ? "win" : "loss"}" role="img"
        title="${esc(label)}"
        aria-label="${esc(label)}"></span>`;
    }).join("")
  }</div>`;
}

const clubLogos = new Set([1, 2, 7, 24, 25, 26, 29, 34, 37, 38, 53, 54, 56, 66, 71, 190, 198, 207, 418, 451, 568, 719]);

const clubColors = {34:"#d32635",190:"#d32f3c",418:"#234a85",53:"#238354",54:"#e77928",198:"#35b9dd",719:"#438ed1",207:"#5396c8",568:"#d93230",66:"#2e66ae",1:"#e5383e",37:"#1a66ae",71:"#4c8ed1",38:"#218c58",56:"#e6b72e",29:"#368dd2",24:"#df4545",7:"#e63743",26:"#4b8dd3",25:"#e0e3e5",451:"#d56a3b",2:"#dd3c49"};
function clubColor(id) { return clubColors[Number(id)] || "#82c6dc"; }
function teamLogo(team, small = false) {
  const id = Number(team?.id);
  const remote = safeLogo(team?.logo);
  const src = clubLogos.has(id) ? `clubs/${id}.png` : remote;
  if (!src) return "";
  const fallback = remote && src !== remote ? ` data-backup="${esc(remote)}"` : "";
  return `<span class="logo-slot ${small ? "small-logo" : "team-logo"}" style="--club-color:${clubColor(id)}"><img src="${esc(src)}" alt=""${fallback} onerror="if(this.dataset.backup){this.src=this.dataset.backup;delete this.dataset.backup}else{this.parentElement.remove()}"></span>`;
}


function teamCard(teamId, showStats = true, opponentId = null) {

  const team = state.teams.get(Number(teamId));
  const stats = state.stats.get(Number(teamId));

  const conference = team?.conference === "west"
    ? "Запад"
    : team?.conference === "east"
      ? "Восток" : "";

  return `
    <div class="team">
      ${teamLogo(team)}
      <div class="team-name">
        ${esc(team?.name || "Команда")}
      </div>

      ${showStats && stats ? `
        <div class="team-stat">
          ${stats.rank} место · ${conference}
        </div>
        <div class="team-stat team-record" role="group" aria-label="Победы: ${esc(stats.wins)}. Поражения: ${esc(stats.losses)}">
          <span class="record-wins" aria-hidden="true">${esc(stats.wins)} В</span>
          <span aria-hidden="true">·</span>
          <span class="record-losses" aria-hidden="true">${esc(stats.losses)} П</span>
        </div>
        ${formDots(teamId)}
      ` : ""}
    </div>
  `;
}

// Прогнозы

function getDraft(matchId) {

  const id = Number(matchId);

  if (!state.drafts.has(id)) {

    const saved = state.predictions.get(id);

    state.drafts.set(id, {
      home: saved?.home_score ?? 0,
      away: saved?.away_score ?? 0,
      method: pickMethod(saved?.finish_type) ?? null
    });
  }

  return state.drafts.get(id);
}

function scoreControl(side, value, id, teamId) {
  const name = esc(state.teams.get(Number(teamId))?.name || (side === "home" ? "Хозяева" : "Гости"));

  return `
    <div class="score-controls">
      <button ${lockControls(id) ? "disabled" : ""} data-score="-1"
              data-side="${side}"
              data-id="${id}"
              aria-label="Уменьшить счёт, ${name}">−</button>
      <span class="score-value" aria-live="polite"
            id="score-${id}-${side}">${value}</span>
      <button ${lockControls(id) ? "disabled" : ""} data-score="1"
              data-side="${side}"
              data-id="${id}"
              aria-label="Увеличить счёт, ${name}">+</button>
    </div>
  `;
}

function saveState(id) {
  const d = getDraft(id);
  const p = state.predictions.get(id);
  const unchanged = p && d.home === p.home_score && d.away === p.away_score && d.method === pickMethod(p.finish_type);
  if (state.saving.has(id)) return ["busy", "Сохраняем…", "Отправка"];
  if (p) return ["saved","Прогноз зафиксирован","✓ Сохранено"];
  return ["new", "Сохранить прогноз", d.home || d.away || d.method ? "Черновик" : "Нет прогноза"];
}

function syncCard(id, clearError = true) {
  const card = $(`match-${id}`);
  if (!card) return;
  const [mode, title, badge] = saveState(id);
  const button = card.querySelector("[data-save]");
  card.querySelectorAll("[data-score],[data-method]").forEach(b => b.disabled = !!lockControls(id));
  card.dataset.mode = mode;
  button.textContent = title;
  button.disabled = mode === "busy" || mode === "saved";
  card.querySelector(".pick-state").textContent = badge;
  const msg = $(`message-${id}`);
  if (clearError || !msg.classList.contains("error")) {
    matchMessage(id, "");
  }
}

function headToHead(match) {
  const pair = [Number(match.home_team_id), Number(match.away_team_id)].sort((x,y) => x-y).join(":");
  const all = new Map((state.historyRows || []).concat(state.matches).map(m => [Number(m.id),m]));
  return [...all.values()].filter(m => m.status === "finished" && m.home_score != null && m.away_score != null
    && Number(m.id) !== Number(match.id)
    && Date.parse(m.start_at) < Date.parse(match.start_at)
    && [Number(m.home_team_id), Number(m.away_team_id)].sort((x,y) => x-y).join(":") === pair)
    .sort((x,y) => Date.parse(y.start_at)-Date.parse(x.start_at));
}

function showHeadToHead(id) {
  const match = state.matches.find(m => Number(m.id) === id);
  if (!match) return;
  const games = headToHead(match);
  if (!games.length) {
    if (!state.historyRows) loadSeasonHistory(true);
    return;
  }
  const name = id => esc(state.teams.get(Number(id))?.name || "Команда");
  $("head-to-head-content").innerHTML = `<h2 id="head-to-head-title">Очные встречи</h2>
    <p class="muted">${name(match.home_team_id)} — ${name(match.away_team_id)} · сезон ${esc(CONFIG.SEASON)}</p>
    <div class="head-to-head-list">${games.map(m => `<div class="head-to-head-game">
      <span class="head-to-head-date">${esc(dateLabel(m.start_at))}</span>
      <div class="head-to-head-score"><span>${name(m.home_team_id)}</span><strong>${esc(m.home_score)}:${esc(m.away_score)}</strong><span>${name(m.away_team_id)}</span></div>
      <small>${esc(RESULT_METHODS[m.finish_type] || "")}</small>
    </div>`).join("")}</div>
    <button type="button" class="club-close" data-close-head-to-head>Закрыть</button>`;
  $("head-to-head-dialog").showModal();
}

function predictionCard(match) {

  const id = Number(match.id);
  const draft = getDraft(id);
  const [mode, title, badge] = saveState(id);
  return `
    <article class="card pick" id="match-${id}" data-mode="${mode}">
      <div class="match-header">
        <span class="kickoff"><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/></svg>${match.status === "live" ? displayStatus(match) : timeLabel(match.start_at)+" МСК"}</span>
        <span class="pick-state" role="status">${badge}</span>
      </div>

      <div class="match-teams">
        <div>
          ${teamCard(match.home_team_id, true, match.away_team_id)}
          ${scoreControl("home", draft.home, id, match.home_team_id)}
        </div>

        <button type="button" class="head-to-head-button" data-head-to-head="${id}" ${headToHead(match).length ? 'aria-label="Показать очные встречи"' : !state.historyRows ? (state.historyFailed ? 'aria-label="Повторить загрузку очных встреч"' : 'disabled aria-label="Загружаем историю встреч"') : 'disabled aria-label="Очных встреч в этом сезоне пока нет"'}>VS</button>

        <div>
          ${teamCard(match.away_team_id, true, match.home_team_id)}
          ${scoreControl("away", draft.away, id, match.away_team_id)}
        </div>
      </div>

      <div class="methods" role="group" aria-label="Способ завершения">
        ${Object.entries(METHODS).map(([key, label]) => `
          <button
            ${lockControls(id) ? "disabled" : ""} aria-pressed="${draft.method === key}" data-method="${key}"
            data-id="${id}"
            class="${draft.method === key ? "active" : ""}">
            ${label}
          </button>
        `).join("")}
      </div>

      <div class="muted deadline ${match.prediction_phase === "break" ? "last-call" : ""}" data-deadline="${id}">${deadlineLabel(match)}</div>
      <button class="primary save-button"
              data-save="${id}"
              ${mode === "busy" || mode === "saved" ? "disabled" : ""}>${title}</button>

      <div id="message-${id}" role="status" class="match-message"></div>
    </article>
  `;
}

// Exact closing time depends on the live feed, including stoppages.
function deadlineLabel(m, now = Date.now()) {
  if (m.prediction_phase === "break") return "Первый перерыв";
  if (m.prediction_phase === "first") return "Идёт 1-й период";
  const minutes = Math.ceil((Date.parse(m.start_at) - now) / 60000);
  if (minutes <= 0 || m.status === "live") return "Ждём данные о периоде · приём до начала 2-го";
  const time = minutes >= 1440 ? Math.floor(minutes/1440)+" д "+Math.floor(minutes%1440/60)+" ч"
    : (minutes >= 60 ? Math.floor(minutes/60)+" ч " : "") + minutes%60+" мин";
  return "До матча " + time;
}

function nextMissing(now = new Date()) {
  if (timeLabel(now) < "20:00") return;
  const tomorrow = dayOffset(dateKey(now),1);
  return availableMatches(tomorrow).find(m => !state.predictions.has(Number(m.id)));
}

function updateShortcut() {
  const button = $("next-missing");
  const m = state.user && nextMissing();
  button.hidden = !m;
  if (!m) return;
  const day = dateKey(m.start_at);
  button.textContent = "Без прогноза · " + (day === state.predictionDate ? "" : day.slice(5).split("-").reverse().join(".")+" · ") + timeLabel(m.start_at) + " →";
  button.onclick = () => {
    const target = nextMissing();
    if (!target) return updateShortcut();
    state.predictionDate = dateKey(target.start_at);
    renderPredictions();
    const card = $("match-"+Number(target.id));
    if (!card) return;
    card.tabIndex = -1;
    card.focus({preventScroll:true});
    card.scrollIntoView({block:"center"});
  };
}

function records(rows) {
  const picks = new Map(rows.map(r => [Number(r.match_id),r]));
  let streak = 0, best = 0, perfect = 0;
  const games = state.matches.filter(m => m.status === "finished").sort((a,b) =>
    Date.parse(a.start_at)-Date.parse(b.start_at) || Number(a.id)-Number(b.id));
  for (const m of games) {
    const p = picks.get(Number(m.id));
    if (p?.points == null || m.home_score == null || m.away_score == null) continue;
    streak = Math.sign(p.home_score-p.away_score) === Math.sign(m.home_score-m.away_score) ? streak+1 : 0;
    best = Math.max(best,streak);
    if (Number(p.points) === 10) perfect++;
  }
  return {streak,best,perfect};
}

function recordSummary(r) {
return `<h3>Серии и рекорды</h3><div class="profile-analysis-rates">
    <div><b>${r.streak}</b><span>Победителей подряд</span></div>
    <div><b>${r.best}</b><span>Лучшая серия</span></div>
    <div><b>${r.perfect}</b><span>Прогнозов на 10 очков</span></div></div>
    <p class="muted">Серия учитывает рассчитанные прогнозы по времени начала матчей.</p>`;
}

function dailyDuel(first, second) {
  const days = new Map();
  const matches = new Map(state.matches.map(m=>[Number(m.id),m]));
  [first,second].forEach((rows,i)=>{
    for (const p of rows) {
      const m = matches.get(Number(p.match_id));
      if (m?.status !== "finished" || p.points == null) continue;
      const key = dateKey(m.start_at);
      if (!days.has(key)) days.set(key,[null,null]);
      const score = days.get(key);
      score[i] = (score[i] ?? 0) + Number(p.points);
    }
  });
  let gap = 0;
  return [...days.keys()].sort().map(day=>{
    const [a,b] = days.get(day);
    gap += (a ?? 0) - (b ?? 0);
    return {day,a,b,gap};
  });
}

const periods = {day:"День", week:"Неделя", month:"Месяц"};
let duelPeriod = "day";
function periodStart(day, mode) {
  if (mode === "month") return day.slice(0,7)+"-01";
  if (mode === "week") {
    const weekday = new Date(day+"T12:00:00Z").getUTCDay();
    return dayOffset(day,-((weekday+6)%7));
  }
  return day;
}

// Input is ordered by Moscow match date. Keep the season gap at the last scored game.
function groupDuel(days, mode) {
  const groups = [];
  for (const d of days) {
    const start = periodStart(d.day,mode);
    if (groups.at(-1)?.start !== start) groups.push({start,a:null,b:null});
    const group = groups.at(-1);
    for (const side of ["a","b"]) {
      if (d[side] != null) group[side] = (group[side] ?? 0) + d[side];
    }
    group.day = d.day;
    group.gap = d.gap;
  }
  return groups;
}

function periodLabel(start, mode) {
  const date = new Date(start+"T12:00:00Z");
  const format = opts => date.toLocaleDateString("ru-RU",{timeZone:"UTC",...opts});
  if (mode === "month") {
    const month = format({month:"long"});
    return month[0].toUpperCase()+month.slice(1)+" "+start.slice(0,4);
  }
  if (mode === "week") {
    const end = dayOffset(start,6);
    const short = s=>s.slice(5).split("-").reverse().join(".");
    return short(start)+" – "+short(end)+" · "+end.slice(0,4);
  }
  return format({day:"numeric",month:"long",year:"numeric"});
}

let duelDate = null;
function dotPicks(user) {
  return sharedRead("dot:"+user.id, () =>
      readAll(()=>state.db.rpc("dot_picks",{nick:user.username}).order("match_id")));
}

function aiReport(rows, start, mode) {
  const title = "ИИ · твои матчи";
  const list = rows?.filter(p=>!start || periodStart(p.day,mode)===start);
  const score = list?.reduce((sum,p)=>sum+p.points,0);
  const exact = list?.filter(p=>p.points===8||p.points===10).length;
  const metrics = list?.length
    ? `<span>Прогнозы <b>${list.length}</b></span><span>Точные <b>${exact}</b></span><strong>${score} очк.</strong>`
    : `<span class="ai-empty">${rows===null?"Нет связи":rows?"Нет расчётов":"Загрузка…"}</span>`;
  return `<div class="ai-report"><span class="ai-title">${title}</span>${metrics}</div>`;
}

async function showDuel(panel, pair, version) {
  const user = state.user;
  const valid = () => state.tab === "leaderboard" && boardVersion === version && state.user === user && panel.isConnected && !playerView;
  try {

    let aiRows;
    const updateAI = () => {
      if (!valid()) return;

      const box = panel.querySelector(".ai-range");
      if (box) box.innerHTML = aiReport(aiRows,box.dataset.start,duelPeriod);
    };
    updateAI();
    setTimeout(()=>{
      if (!valid()) return;
      dotPicks(user).then(picks=>{
      if (!valid()) return;
      const games = new Map(state.matches.map(m=>[Number(m.id),m]));
      aiRows = picks.flatMap(p=>{
        const m = games.get(Number(p.match_id));
        return m?.status==="finished" && p.points!=null && state.predictions.has(Number(m.id))
          ? [{day:dateKey(m.start_at),points:Number(p.points)}] : [];
      });
      updateAI();
      }).catch(()=>{aiRows=null;updateAI()});
    },150);
    const rows = await Promise.all(pair.map(p => p.user_id === user.id ? [...state.predictions.values()]
      : playerPicks(user,p.user_id)));
    if (!valid()) return;
    const daily = dailyDuel(...rows);
    function renderPeriod() {
      const days = groupDuel(daily,duelPeriod);
      if (!days.length) {panel.textContent = "Сравнение появится после первого расчёта."; return;}
      const names = pair.map(p=>esc(p.username));
      const max = Math.max(1,...daily.map(d=>Math.abs(d.gap)));
      const x = i=> daily.length === 1 ? 150 : 8+284*i/(daily.length-1);
      const y = d=> 48-39*d.gap/max;
      const line = daily.map((d,i)=>x(i)+","+y(d)).join(" ");
      const date = day=>day.split("-").reverse().join(".");
      function draw(i) {
        const d = days[i];
        const first = daily.findIndex(item=>periodStart(item.day,duelPeriod)===d.start);
        const last = daily.findIndex(item=>item.day===d.day);
        const delta = (d.a ?? 0)-(d.b ?? 0);
        const lead = d.gap ? names[d.gap>0?0:1]+" впереди на "+Math.abs(d.gap) : "Общий счёт равный";
        panel.innerHTML = `<h3>Сравнение очков</h3>
          <div class="period-switch" role="group" aria-label="Период сравнения">
            ${Object.entries(periods).map(([key,title])=>`<button data-period="${key}" aria-pressed="${key===duelPeriod}">${title}</button>`).join("")}
          </div>
          <div class="duel-day"><button aria-label="Предыдущий период" ${i===0?"disabled":""}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg></button>
          <strong aria-live="polite">${periodLabel(d.start,duelPeriod)}</strong><button aria-label="Следующий период" ${i===days.length-1?"disabled":""}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg></button></div>
          <div class="duel-numbers"><span>${names[0]}</span><b>${d.a??"—"} : ${d.b??"—"}</b><span>${names[1]}</span></div>
          <p>${delta ? names[delta>0?0:1]+" +"+Math.abs(delta)+" за "+({day:"день",week:"неделю",month:"месяц"})[duelPeriod] : "Поровну"}</p>
          <div class="ai-range" data-start="${d.start}">${aiReport(aiRows,d.start,duelPeriod)}</div>
          <h3>Отрыв с начала сезона</h3>
          <small>Выше нуля — ${names[0]}, ниже — ${names[1]}</small>
          <svg viewBox="0 0 300 96" role="img" aria-label="Разница очков за сезон. На выбранную дату: ${lead}">
            ${first<last ? `<rect x="${x(first)-4}" width="${x(last)-x(first)+8}" height="96" rx="5" fill="#62ebdf" opacity=".09"/>` : ""}
            <path d="M4 48H296" stroke="#a2bfd4" stroke-dasharray="4 4"/>
            <polyline points="${line}" fill="none" stroke="#62ebdf" stroke-width="2.5" stroke-linejoin="round"/>
            <circle cx="${x(last)}" cy="${y(d)}" r="5" fill="#ffda95"/>
          </svg>
          <div class="axis"><small>${date(daily[0].day)}</small><small>${daily.length>1?date(daily.at(-1).day):""}</small></div>
          <p>На ${date(d.day)} · ${lead}</p><small>Только рассчитанные прогнозы. Прочерк означает, что расчётов нет.</small>`;
        panel.querySelectorAll("[data-period]").forEach(button=>button.onclick=()=>{
          if (duelPeriod === button.dataset.period) return;
          duelPeriod = button.dataset.period;
          renderPeriod();
          panel.querySelector('[aria-pressed="true"]').focus({preventScroll:true});
        });
        panel.querySelectorAll(".duel-day button").forEach((button,k)=>button.onclick=()=>{
          const next=i+(k?1:-1);
          duelDate=next===days.length-1?null:days[next].day;
          draw(next);
          const buttons = panel.querySelectorAll(".duel-day button");
          (buttons[k].disabled ? buttons[1-k] : buttons[k]).focus({preventScroll:true});
        });
      }
      const index=duelDate ? days.findIndex(d=>d.start===periodStart(duelDate,duelPeriod)) : -1;
      draw(index<0?days.length-1:index);
    }
    renderPeriod();
  } catch { if(valid()) panel.textContent="Сравнение временно недоступно."; }
}

function availableMatches(selectedDate) {
  const limit = Date.now() +
    CONFIG.PREDICTION_DAYS * 86400000;

  return state.matches.filter(m =>
    canPredict(m) &&
    dateKey(m.start_at) === selectedDate &&
    Date.parse(m.start_at) <= limit
  );
}

function showPredictionCount(matches) {
  updateShortcut();
  const count = matches.length;
  const saved = matches.filter(m => state.predictions.has(Number(m.id))).length;
  const progress = $("day-progress");
  progress.hidden = !state.user || !count;
  progress.max = count || 1;
  progress.value = saved;
  $("prediction-count").textContent = progress.hidden
    ? "Доступно матчей: " + count
    : "Сохранено прогнозов: " + saved + " из " + count;
}

function dayOffset(date, days) {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0,10);
}

function predictionRange(today) {
  const first = state.matches[0];
  const yesterday = dayOffset(today,-1);
  return {
    min: first && dateKey(first.start_at) < yesterday ? dateKey(first.start_at) : yesterday,
    max: dayOffset(today,CONFIG.PREDICTION_DAYS)
  };
}

document.addEventListener("toggle", event => {
  const el = event.target;
  if (!el.matches?.("[data-rival-fold]") || !el.isConnected) return;
  const id = Number(el.dataset.rivalFold);
  if (el.open) state.openRivals.add(id); else state.openRivals.delete(id);
}, true);

function renderPredictions() {
  const today = dateKey();
  const {min, max: maxDateKey} = predictionRange(today);
  if (!state.predictionDate) state.predictionDate = today;
  const selectedDate = state.predictionDate;
  $("prediction-date-label").textContent = dateLabel(selectedDate + "T12:00:00Z");
  $("prediction-day-label").textContent =
    selectedDate === today ? "Сегодня" :
    selectedDate === dayOffset(today,-1) ? "Вчера" :
    selectedDate === dayOffset(today,1) ? "Завтра" : "";
  $("prediction-prev").disabled = selectedDate <= min;

  $("prediction-next").disabled =
    selectedDate >= maxDateKey;

  $("prediction-today").hidden =
    selectedDate === today;

  if (!state.matches.length && !state.scheduleLoaded) {
    $("prediction-count").textContent = $("notice").classList.contains("error") ? "Ожидаем соединения…" : "Загружаем расписание…";
    $("prediction-list").innerHTML = "";
    return;
  }
  const matches = availableMatches(selectedDate);
  const closed = selectedDate > today ? [] : state.matches
    .filter(m => !canPredict(m) && dateKey(m.start_at) === selectedDate)
    .map(match => ({...state.predictions.get(Number(match.id)), match}));
  showPredictionCount(matches);
  if (!matches.length && (closed.length || selectedDate < today)) {
    $("prediction-count").textContent = "Матчей: " + closed.length +
      (state.user ? " · Очки за день: " + dayTotal(closed) : "");
  }
  $("prediction-list").innerHTML = matches.map(m => state.predictions.has(Number(m.id)) ? gameCard({...state.predictions.get(Number(m.id)),match:m},true) : predictionCard(m)).join("") +
    (matches.length && closed.length ? "<h3>Другие матчи дня</h3>" : "") +
    closed.map(g => gameCard(g,true)).join("") ||
    empty(selectedDate < today ? "На эту дату нет загруженных матчей." : "На эту дату нет доступных прогнозов.");
  updateOpponents();
  closed.forEach(g => state.newPoints.delete(Number(g.match.id)));
  loadSeasonHistory();
}

async function loadSeasonHistory(force = false) {
  if (!state.db || state.historyLoading || (state.historyRows && !force) || (state.historyFailed && !force)) return;
  state.historyLoading = true;
  state.historyFailed = false;
  try {
    const {data,error} = await state.db.functions.invoke("khl-season-history", {body:{}});
    if (error || !Array.isArray(data?.matches)) throw error || new Error("History unavailable");
    state.historyRows = data.matches;
  } catch {
    state.historyFailed = true;
  } finally {
    state.historyLoading = false;
    if (state.tab === "inside") renderInside();
    document.querySelectorAll("[data-head-to-head]").forEach(button => {
      const m = state.matches.find(row => Number(row.id) === Number(button.dataset.headToHead));
      if (!m) return;
      const available = headToHead(m).length > 0;
      button.disabled = !available && !state.historyFailed;
      button.setAttribute("aria-label", available ? "Показать очные встречи" : state.historyFailed ? "Повторить загрузку очных встреч" : "Очных встреч в этом сезоне пока нет");
      button.title = available ? "Очные встречи" : state.historyFailed ? "Не удалось загрузить историю. Нажми для повтора" : "Очных встреч в этом сезоне пока нет";
    });
  }
}

async function updateOpponents() {
  const request = ++state.rivalsVersion, user = state.user;
  const slots = $("prediction-list").querySelectorAll("[data-opponent]");
  if (!user || !slots.length) return;
  const current = () => request === state.rivalsVersion && state.user?.id === user.id;
  try {
    const players = await rankedPlayers(user.id);
    if (!current() || !players) return;
    const dotRequest = dotPicks(user).catch(()=>[]);
    const rivals = await Promise.all(players.filter(p => p.user_id !== user.id).map(async player => {
      const rows = await playerPicks(user,player.user_id);
      return {name:player.username, picks:new Map(rows.map(p => [Number(p.match_id),p]))};
    }));
    if (!current()) return;
    const games = new Map(state.matches.map(m => [Number(m.id),m]));
    const dot = new Map((await dotRequest).map(p=>[Number(p.match_id),p]));
    if (!current()) return;
    for (const slot of slots) {
      const id = Number(slot.dataset.opponent), match = games.get(id);
      if (!match) continue;
      const entries = rivals.map(({name,picks})=>({name,pick:picks.get(id)}));
      const forecast = dot.get(id);
      if (forecast && state.predictions.has(id)) entries.push({name:"ИИ",pick:forecast});
      slot.innerHTML = entries.map(({name,pick}) =>
         '<div class="rival-entry '+(pick === forecast && forecast ? 'rival-ai' : 'rival-human')+'">'+resultRows({...pick,match},name)+'</div>'
      ).join("");
    }
  } catch {
    if (current()) slots.forEach(slot => { slot.textContent = "Прогноз соперника недоступен"; });
  }
}

function matchMessage(id, message, error = false) {

  const element = $(`message-${id}`);

  if (!element) return;

  element.textContent = message;
  element.className = "match-message " +
    (error ? "error" : "saved");
}

async function savePrediction(id) {

  if (!state.user) {
    openAuth();
    return;
  }

  if (!state.profile) {
    matchMessage(id, "Сначала создай профиль.", true);
    showTab("profile");
    return;
  }

  if (lockControls(id)) return;

  const match = state.matches.find(m => Number(m.id) === id);
  const draft = { ...getDraft(id) };

  if (!match || !canPredict(match)) {
    matchMessage(id, "Приём прогнозов закрыт.", true);
    return;
  }

  if (draft.home === draft.away) {
    matchMessage(id, "Итоговый счёт не может быть ничейным.", true);
    return;
  }

  if (!METHODS[draft.method]) {
    matchMessage(id, "Выбери способ завершения матча.", true);
    return;
  }

  if (
    draft.method !== "reg" &&
    Math.abs(draft.home - draft.away) !== 1
  ) {
    matchMessage(
      id,
      "В дополнительное время разница должна быть в одну шайбу.",
      true
    );
    return;
  }

  const userId = state.user.id;
  state.saving.add(id);
  syncCard(id);
  try {
    const result = await state.db.rpc("game_save", {
      nick:state.user.username, game:id, h:draft.home, a:draft.away,
      method:draft.method, is_edit:false
    });
    if (result.error) throw result.error;

    if (state.user?.id !== userId) return;

    state.drafts.delete(id);
    // Ignore reads started before this save completed.
    state.picksRevision++;
    state.predictions.set(id, result.data);
    if (state.tab === "predictions") {
      renderPredictions();
      requestAnimationFrame(() => animateOnce(document.querySelector(`[data-game-id="${id}"]`) || $(`match-${id}`), "save-confirmed"));
    }

  } catch (error) {
    if (state.user?.id === userId) matchMessage(id, "Не удалось сохранить: " + error.message, true);
  } finally {
    state.saving.delete(id);
    if (state.user?.id === userId) syncCard(id, false);
  }
}

// Расписание

function updateTeamFilter() {

  const select = $("schedule-team");
  const previous = select.value;

  const teams = [...state.teams.values()]
    .sort((a, b) => a.name.localeCompare(b.name, "ru"));

  select.innerHTML =
    '<option value="all">Все команды</option>' +
    teams.map(t =>
      `<option value="${Number(t.id)}">${esc(t.name)}</option>`
    ).join("");

  select.value = [...select.options].some(
    option => option.value === previous
  ) ? previous : "all";
}

function schedulePrediction(match) {
  if (match.status !== "finished" || !state.user) return "";
  const p = state.predictions.get(Number(match.id));
  if (!p) return "";
  const exact = Number(p.home_score) === Number(match.home_score) && Number(p.away_score) === Number(match.away_score);
  const winner = Math.sign(Number(p.home_score) - Number(p.away_score)) === Math.sign(Number(match.home_score) - Number(match.away_score));
  const result = exact ? "exact" : winner ? "winner" : "miss";
  const label = exact ? "Точный счёт" : winner ? "Победитель угадан" : "Победитель не угадан";
  const points = p.points == null ? "" : ` · ${esc(p.points)} очк.`;
  return `<div class="schedule-prediction schedule-prediction--${result}"><span>Твой прогноз ${esc(p.home_score)}:${esc(p.away_score)} · ${esc(METHODS[pickMethod(p.finish_type)] || "")}</span><strong>${label}${points}</strong></div>`;
}

let matchDetailsRequest = 0;
const reportCache = new Map();
const displayVal = v => v == null ? "—" : esc(v);
const numFmt = v => Number(v).toLocaleString("ru-RU",{maximumFractionDigits:2});
const ratio = (v,n) => n ? numFmt(100*v/n)+"%" : "—";
const gamePeriod = p => ({1:"1-й период",2:"2-й период",3:"3-й период",4:"Овертайм",5:"Буллиты",10:"Первый перерыв",20:"Второй перерыв",30:"Перерыв"})[p] || "Матч в процессе";
function reportFor(m) {
 const d=reportCache.get(Number(m.id));
 return d && d.home.khl_id==m.home_team_id && d.away.khl_id==m.away_team_id ? d : null;
}
async function reports(ms,refresh=false){
 const need=ms.filter(m=>refresh||!reportFor(m));
 if(!need.length)return;
 const {data,error}=await state.db.functions.invoke("khl-details",{body:{games:need.map(m=>({match:Number(m.id),web:m.event_id}))}});
 if(error||!data?.rows)throw Error("Нет данных");
 for (const d of data.rows) if(d?.home && d.away)reportCache.set(Number(d.khl_id),d);
}
function reportClub(t,i){
 return state.teams.get(Number(t.khl_id))?.name || t.name || (i===0?"Хозяева":"Гости");
}
function periodTable(scores,teams){
 const parts=["first_period","second_period","third_period","overtime","bullitt"].map((key,i)=>{
  const pair=String(scores?.[key]??"").match(/^\s*(\d+)\s*[:–-]\s*(\d+)\s*$/);
  return {label:["1-й","2-й","3-й","ОТ","Б"][i],pair};
 }).filter((p,i)=>i<3||p.pair);
 if(!parts.some(p=>p.pair))return "";
 return '<h3>Счёт по периодам</h3><div class="report-box"><table class="period-grid"><thead><tr><th scope="col">Команда</th>'+
 parts.map(p=>'<th scope="col">'+p.label+'</th>').join("")+'</tr></thead><tbody>'+
 teams.map((t,i)=>'<tr class="side-'+i+'"><th scope="row">'+esc(reportClub(t,i))+'</th>'+
 parts.map(({pair})=>'<td>'+(!pair?'—':Number(pair[i+1])>Number(pair[2-i])?'<b>'+pair[i+1]+'</b>':pair[i+1])+'</td>').join("")+'</tr>').join("")+'</tbody></table></div>';
}
function reportEvents(d){
 const events=[...(d.goals||[]).map(g=>({...g,goal:true})),...(d.penalties||[])].sort((a,b)=>a.time-b.time);
 let period="",html="";
 for(const e of events){
  const person=e.author||e.violator;
  const teams=[d.home,d.away], teamId=person?.team_id??e.team_id;
  const index=teams.findIndex(t=>teamId!=null&&String(t.id)===String(teamId));
  const club=index<0?"":reportClub(teams[index],index);
  const title=e.status_abbr==="шб"?"Буллиты":e.period?gamePeriod(e.period):"Другие события";
  if(period!==title){period=title;html+='<h4>'+esc(title)+'</h4>'}
  const clock=e.time==null?"—":Math.floor(e.time/60)+":"+String(e.time%60).padStart(2,"0");
  const desc=e.goal?[e.status,e.assistants?.map(p=>p.name).join(", ")]:[e.penalty_reason];
  const label=e.goal?'<span class="goal-label">'+esc(club||"Гол")+'</span>':"";
  const note=[e.goal?"":club,...desc].filter(Boolean).join(" · ");
  html+='<div class="event-row'+(e.goal?' goal-row side-'+index:'')+'"><time>'+clock+'</time><div>'+label+'<b>'+esc(person?.name||(e.goal?"Гол":"Штраф"))+'</b>'+(note?'<small>'+esc(note)+'</small>':'')+'</div><strong>'+ (e.goal?displayVal(e.score):e.penalty_time!=null?esc(e.penalty_time)+" мин":"Штраф")+'</strong></div>';
 }
 return html||'<p class="muted">Событий пока нет</p>';
}
function gameReport(d){
 const pairs=[["В створ","shots"],["Все броски","shots_all"],["Большинство",t=>t.ppg!=null&&t.ppc!=null?t.ppg+" / "+t.ppc:null],["Штраф, мин","pim"],["Вбрасывания","vbr"],["Силовые приёмы","hits"],["Блокировки","bls"],["Голы в меньшинстве","shg"]];
 const compare=pairs.map(([label,k])=>{
 const val=t=>displayVal(typeof k==="function"?k(t):t[k]);
 return '<div class="stat-pair"><b>'+val(d.home)+'</b><span>'+label+'</span><b>'+val(d.away)+'</b></div>';
 }).join("");
 const teams=[d.home,d.away];
 const names=teams.map((t,i)=>'<b class="side-'+i+'">'+esc(reportClub(t,i))+'</b>');
 return periodTable(d.scores,teams)+'<h3>Сравнение команд</h3><div class="report-box"><div class="stat-pair stat-clubs">'+names[0]+'<span>Показатель</span>'+names[1]+'</div>'+compare+'</div><h3>Ход матча</h3>'+reportEvents(d);
}
let reportTimer;
async function showMatchDetails(id){
 const dialog=$("match-details-dialog"),content=$("match-details-content"),request=++matchDetailsRequest;
 const m=state.matches.find(m=>Number(m.id)===id); if(!m)return;
 clearTimeout(reportTimer);
 const title=[m.home_team_id,m.away_team_id].map(id=>esc(state.teams.get(Number(id))?.name)).join(" — ");
 content.innerHTML='<button class="report-back" data-close-match-details>К матчам</button><h2 id="match-details-title">'+title+'</h2><div class="match-detail-score" id="game-score"></div><div class="muted" id="game-state"></div><div id="game-report"></div><small id="game-update"></small>';
 dialog.showModal();dialog.scrollTop=0;
 const current=()=>request===matchDetailsRequest&&dialog.open;
 async function update(){
  if(!current())return;
  const row=state.matches.find(x=>Number(x.id)===id)||m;
  const final=row.status==="finished", live=recentScore(row);
  const actual=final?row:live;
  const when=dateLabel(row.start_at)+" · "+timeLabel(row.start_at)+" МСК";
  $("game-score").textContent=actual ? actual.home_score+":"+actual.away_score : "";
  $("game-state").textContent=when+" · "+(final?RESULT_METHODS[row.finish_type]||"Завершён":live?gamePeriod(live.period):displayStatus(row));
  if(!final&&!live&&row.status!=="live"&&row.prediction_phase!=="closed"){ $("game-update").textContent=displayStatus(row);return; }
  $("game-update").textContent="Обновляем статистику…";
  try{
   const ref=state.historyRows?.find(x=>Number(x.id)===id)||row;
   const previous=reportFor(row);
   await reports([ref],!final||previous?.game_state_key!=="finished");
   if(!current())return;
   const d=reportFor(row);
   if(!d||final&&d.game_state_key!=="finished"||d===previous&&(!final||d.game_state_key!=="finished"))throw Error();
   if(!final&&d.score)$("game-score").textContent=d.score;
   if(!final)$("game-state").textContent=when+" · "+(d.game_state_key==="finished"?"Завершён":gamePeriod(d.period));
   $("game-report").innerHTML=gameReport(d);
   $("game-update").textContent="Обновлено в "+timeLabel(d.updated)+" МСК";
  }catch{
   if(!current())return;
   $("game-update").textContent="Статистика временно недоступна. ";
   const retry=document.createElement("button");retry.textContent="Повторить";retry.onclick=()=>{clearTimeout(reportTimer);update()};$("game-update").append(retry);
   if(!$("game-report").innerHTML){
    const {data}=await state.db.rpc("match_period_scores",{game_id:id});
    if(current()&&data&&!$("game-report").innerHTML)$("game-report").innerHTML=periodTable(data,[{khl_id:row.home_team_id},{khl_id:row.away_team_id}]);
   }
  }
  if(current()&&!final)reportTimer=setTimeout(update,30000);
 }
 update();
}
let clubVersion=0;
function clubSummary(games,id,s){
 const home=g=>Number(g.home_team_id)===id;
 const gf=g=>Number(home(g)?g.home_score:g.away_score),ga=g=>Number(home(g)?g.away_score:g.home_score);
 const win=g=>gf(g)>ga(g),sum=fn=>games.reduce((n,g)=>n+fn(g),0);
 const record=list=>list.length?list.filter(win).length+" В · "+list.filter(g=>!win(g)).length+" П":"—";
 const streak=games.findIndex(g=>win(g)!==win(games[0]));
 const rows=[["Матчи",s.played],["Очки",s.points],["Победы",s.wins],["Поражения",s.losses],["Шайбы",games.length?sum(gf)+" : "+sum(ga):"—"],["За матч",games.length?numFmt(sum(gf)/games.length)+" : "+numFmt(sum(ga)/games.length):"—"],["Дома",record(games.filter(home))],["В гостях",record(games.filter(g=>!home(g)))],["Серия",games.length?(streak<0?games.length:streak)+(win(games[0])?" В":" П"):"—"]];
 return '<div class="club-grid">'+rows.map(([l,v])=>'<div><small>'+l+'</small><b>'+displayVal(v)+'</b></div>').join("")+'</div><h3>Последние матчи</h3>'+ (games.slice(0,5).map(g=>'<div class="club-game"><small>'+esc(dateKey(g.start_at).slice(5).split("-").reverse().join("."))+'</small><span>'+esc(state.teams.get(Number(home(g)?g.away_team_id:g.home_team_id))?.name)+'</span><b class="'+(win(g)?"win-text":"loss-text")+'">'+gf(g)+':'+ga(g)+'</b></div>').join("")||"—");
}
function squadStats(games,id){
 const players=new Map(),special={ppg:0,ppc:0,against:0,chances:0,shots:0,n:0,pp:0,pk:0};
 const list=games.map(reportFor).filter(d=>d?.game_state_key==="finished");
 for(const d of list){
  const [t,other]=d.home.khl_id==id?[d.home,d.away]:[d.away,d.home];
  if(t.ppg!=null&&t.ppc!=null){special.ppg+=+t.ppg;special.ppc+=+t.ppc;special.pp++}
  if(other.ppg!=null&&other.ppc!=null){special.against+=+other.ppg;special.chances+=+other.ppc;special.pk++}
  if(t.shots!=null){special.shots+=+t.shots;special.n++}
  const goals=(d.goals||[]).filter(g=>g.author?.team_id==t.id&&g.status_abbr!=="шб");
  for(const p of t.players){
   if(!p.khl_id)continue;
   let v=players.get(p.khl_id);
   if(!v){v={id:p.khl_id,name:p.name,number:p.shirt_number,role:p.role_key,gp:0,g:0,a:0,pts:0,pim:0,toi:0,shots:0,last:d===list[0]};players.set(p.khl_id,v)}
   if(!(p.stats?.toi>0))continue;
   const same=x=>x?.shirt_number===p.shirt_number&&x?.name===p.name;
   v.gp++;v.toi+=p.stats.toi;v.g+=goals.filter(g=>same(g.author)).length;
   v.a+=goals.filter(g=>g.assistants?.some(same)).length;v.pts=v.g+v.a;
   for(const k of ["pim","shots"])v[k]=v[k]==null||p.stats[k]==null?null:v[k]+Number(p.stats[k]);
  }
 }
 return {players:[...players.values()],special,count:list.length,latest:list[0]};
}
// One compact entry per completed game. Club splits survive mid-season transfers.
const skGames=new Map();
let skLimit=15,skVersion=0,skBusy=false,skTotal=0,skLoaded=0,skKey="";
const skFields={pts:"Очки",g:"Голы",a:"Передачи",gp:"Игры",avg:"Очки / игра",shots:"Броски",pim:"Штраф, мин"};
function skOptions(){
 const goalie=$("sk-role").value==="goaltender";
 const sort=$("sk-sort"),last=sort.value;
 sort.innerHTML=Object.entries(skFields).filter(([k])=>!goalie||["gp","pim"].includes(k))
   .map(([k,v])=>'<option value="'+k+'">'+v+'</option>').join("");
 if([...sort.options].some(o=>o.value===last))sort.value=last;
}
function skActive(){return state.tab==="season-page"&&$("player-stats").open}
function skSchedule(){
 const club=+$("sk-club").value;
 const games=new Map();
 for(const m of [...state.matches,...(state.historyRows||[])]){
  if(m.status==="finished"&&(!club||[+m.home_team_id,+m.away_team_id].includes(club)))games.set(+m.id,m);
 }
 return [...games.values()].sort((a,b)=>Date.parse(b.start_at)-Date.parse(a.start_at));
}
function skRead(m){
 const key="khl.407.players.1."+Number(m.id);
 if(skGames.has(key))return skGames.get(key);
 let rows;
 try{
  const stored=JSON.parse(localStorage.getItem(key));
  if(stored?.until>Date.now()&&Array.isArray(stored.rows))rows=stored.rows;
 }catch{}
 if(!rows){
  const d=reportFor(m);
  if(d?.game_state_key!=="finished"||!d.home.players?.length||!d.away.players?.length||!Array.isArray(d.goals))return;
  rows=[];
  for(const t of [d.home,d.away]){
   const group=squadStats([m],t.khl_id).players.filter(p=>p.gp);
   if(!group.length)return;
   for(const p of group)rows.push([+t.khl_id,p.id,p.name,p.role,p.g,p.a,p.shots,p.pim]);
  }
  try{localStorage.setItem(key,JSON.stringify({until:Date.now()+7*86400000,rows}))}catch{}
 }
 skGames.set(key,rows);
 return rows;
}
function skRank(games,club,role,sort){
 const map=new Map();
 skLoaded=0;
 for(const m of games){
  const rows=skRead(m);
  if(!rows)continue;
  skLoaded++;
  for(const [team,id,name,pos,g,a,shots,pim] of rows){
   if(club&&team!==club)continue;
   const p=map.get(id)||{id,name,pos,teams:new Set(),gp:0,g:0,a:0,shots:0,pim:0};
   p.teams.add(team);p.gp++;p.g+=g;p.a+=a;p.pts=p.g+p.a;p.avg=p.pts/p.gp;
   p.shots=p.shots==null||shots==null?null:p.shots+shots;
   p.pim=p.pim==null||pim==null?null:p.pim+pim;
   map.set(id,p);
  }
 }
 return [...map.values()].filter(p=>role?p.pos===role:p.pos!=="goaltender")
  .sort((a,b)=>(b[sort]??-1)-(a[sort]??-1)||b.pts-a.pts||b.g-a.g||a.name.localeCompare(b.name,"ru"));
}
function skDraw(){
 if(!skActive())return;
 const games=skSchedule(),role=$("sk-role").value,sort=$("sk-sort").value;
 const normalize=s=>s.toLowerCase().replaceAll("ё","е").trim();
 const query=normalize($("sk-search").value);
 const list=skRank(games,+$("sk-club").value,role,sort).map((p,i)=>({...p,rank:i+1})).filter(p=>normalize(p.name).includes(query));
 const show=(p,k)=>p[k]==null?"—":k==="avg"?numFmt(p[k]):p[k];
 const container=$("sk-list");
 const focus=container.contains(document.activeElement)?document.activeElement.closest("details")?.dataset.skId:null;
 const expanded=new Set([...container.querySelectorAll("details[open]")].map(el=>el.dataset.skId));
 container.innerHTML=list.slice(0,skLimit).map(p=>{
  const clubs=[...p.teams].map(t=>state.teams.get(t)).filter(Boolean);
  const key=esc(p.id);
  const numbers=[...$("sk-sort").options].filter(o=>o.value!==sort||role==="goaltender").map(o=>'<div><b>'+show(p,o.value)+'</b><small>'+o.text+'</small></div>').join("");
  return '<details data-sk-id="'+key+'"'+(expanded.has(key)?" open":"")+'><summary><span>'+p.rank+'</span><span>'+teamLogo(clubs[0],true)+'</span><b>'+esc(p.name)+'<small>'+esc(clubs.map(t=>t.name).join(" · "))+'</small></b><strong>'+show(p,sort)+'</strong></summary><div class="sk-values">'+numbers+'</div></details>';
 }).join("");
 if(focus)[...container.children].find(el=>el.dataset.skId===focus)?.querySelector("summary").focus({preventScroll:true});
 $("sk-more").hidden=list.length<=skLimit;
 const partial=skLoaded<skTotal||state.historyFailed;
 $("sk-status").textContent=(skBusy?"Загрузка":"Протоколы")+" · "+skLoaded+" из "+skTotal+
   (partial?" · Неполные данные":"")+(!skBusy&&!list.length?(skLoaded?" · Никого не нашли":" · Нет данных"):"");
 if(!skBusy&&partial){
  const retry=document.createElement("button");retry.textContent="Повторить";retry.onclick=()=>skLoad(true);$("sk-status").append(" ",retry);
 }
}
async function skLoad(force=false){
 const v=++skVersion,active=()=>v===skVersion&&skActive();
 skBusy=true;
 $("sk-status").textContent="Загружаем сезон…";
 while(state.historyLoading&&active())await new Promise(r=>setTimeout(r,150));
 if(!active())return;
 if(!state.historyRows||force)await loadSeasonHistory(true);
 if(!active())return;
 const games=skSchedule(),club=+$("sk-club").value;
 const expected=club?+state.stats.get(club)?.played:[...state.stats.values()].reduce((n,t)=>n+Number(t.played||0),0)/2;
 skTotal=Math.max(games.length,Math.ceil(expected||0));
 skKey=games.map(m=>m.id).join(",");
 const todo=games.filter(m=>!skRead(m));
 skDraw();
 let failures=0;
 for(let i=0;i<todo.length&&active()&&failures<3;i+=5){
  const batch=todo.slice(i,i+5);
  const uncached=batch.filter(m=>!reportFor(m));
  try{await reports(batch,true)}catch{}
  if(!active())return;
  let ok=false;
  for(const m of batch)if(skRead(m))ok=true;
  // Keep compact rows only for older games fetched solely for this screen.
  for(const m of uncached)if(skRead(m)&&!state.matches.some(g=>+g.id===+m.id))reportCache.delete(+m.id);
  failures=ok?0:failures+1;
  skDraw();
 }
 if(active()){skBusy=false;skDraw()}
}
$("player-stats").addEventListener("toggle",()=>{
 if(!skActive()){skVersion++;skBusy=false;return}
 const select=$("sk-club"),club=select.value;
 select.innerHTML='<option value="">Вся КХЛ</option>'+[...state.teams.values()].sort((a,b)=>a.name.localeCompare(b.name,"ru")).map(t=>'<option value="'+Number(t.id)+'">'+esc(t.name)+'</option>').join("");
 select.value=club;
 skOptions();skLoad();
});
$("sk-club").onchange=()=>{skLimit=15;skLoad()};
$("sk-role").onchange=()=>{skOptions();skLimit=15;skDraw()};
$("sk-search").oninput=$("sk-sort").onchange=()=>{skLimit=15;skDraw()};
$("sk-more").onclick=()=>{skLimit+=15;skDraw()};

function drawSquad(games,id){
 const {players,special:s,count,latest}=squadStats(games,id);
 const current=$("roster-mode").value==="last",sort=$("roster-sort").value;
 const cols=[["gp","И"],["g","Г"],["a","П"],["pts","О"],["shots","БВ"],["pim","Штр"]];
 $("club-extra").innerHTML='<div class="club-grid">'+[["Большинство",ratio(s.ppg,s.ppc)],["Меньшинство",ratio(s.chances-s.against,s.chances)],["В створ за игру",s.n?numFmt(s.shots/s.n):"—"]].map(([l,v])=>'<div><small>'+l+'</small><b>'+v+'</b></div>').join("")+'</div>';
 $("club-sample").textContent="Статистика по протоколам · "+count+" из "+games.length+" игр";
 $("squad-hint").textContent=latest?(current?"Заявка на "+dateKey(latest.start_at).split("-").reverse().join(".")+". ":"Все участники загруженных матчей. ")+"Показатели по загруженным играм сезона.":"Заявки пока недоступны.";
 $("club-roster").innerHTML=[["forward","Нападающие"],["defensemen","Защитники"],["goaltender","Вратари"]].map(([role,label])=>{
 const group=players.filter(p=>p.role===role&&(!current||p.last)).sort((a,b)=>sort==="name"?a.name.localeCompare(b.name,"ru"):(b[sort]??-1)-(a[sort]??-1)||a.name.localeCompare(b.name,"ru"));
 const fields=role==="goaltender"?[["gp","И"],["toi","Мин"],["pim","Штр"]]:cols;
 return !group.length?"":'<h4>'+label+'</h4><div class="roster-scroll"><table><thead><tr><th>Игрок</th>'+fields.map(([,l])=>'<th>'+l+'</th>').join("")+'</tr></thead><tbody>'+group.map(p=>'<tr><td>'+displayVal(p.number)+' · '+esc(p.name)+'</td>'+fields.map(([k])=>'<td>'+displayVal(k==="toi"?Math.round(p.toi):k!=="gp"&&!p.gp?null:p[k])+'</td>').join("")+'</tr>').join("")+'</tbody></table></div>';
 }).join("");
}
async function openClub(id){
 const team=state.teams.get(id),s=state.stats.get(id),dialog=$("club-dialog"),version=++clubVersion;
 if(!team||!s)return;
 const active=()=>dialog.open&&version===clubVersion;
 $("club-body").innerHTML='<button class="report-back" data-club-close>К таблице</button><h2 id="club-name">'+teamLogo(team,true)+esc(team.name)+'</h2><p class="muted">'+(team.conference==="west"?"Запад":"Восток")+' · '+esc(s.rank)+' место · '+esc(CONFIG.SEASON)+'</p><div id="club-summary">'+clubSummary([],id,s)+'</div><p id="club-loading">Загружаем сезон…</p><h3 id="club-sample"></h3><div id="club-extra"></div><h3>Состав и статистика</h3><div class="roster-controls"><select id="roster-mode" aria-label="Состав"><option value="last">Последняя заявка</option><option value="all">Все за сезон</option></select><select id="roster-sort" aria-label="Сортировка">'+[["pts","Очки"],["gp","Игры"],["g","Голы"],["a","Передачи"],["shots","Броски"],["pim","Штраф"],["toi","Время на льду"],["name","Фамилия"]].map(([k,l])=>'<option value="'+k+'">'+l+'</option>').join("")+'</select></div><p id="squad-hint" class="muted"></p><div id="club-roster"></div>';
 if(!dialog.open)dialog.showModal();dialog.scrollTop=0;
 while(state.historyLoading&&active())await new Promise(resolve=>setTimeout(resolve,200));
 if(!active())return;
 if(!state.historyRows||state.historyRows.filter(g=>g.home_team_id==id||g.away_team_id==id).length<s.played)await loadSeasonHistory(true);
 if(!active())return;
 const all=new Map(state.matches.filter(g=>g.status==="finished").map(g=>[Number(g.id),g]));
 for(const m of state.historyRows||[])all.set(Number(m.id),m);
 const games=[...all.values()].filter(g=>g.home_team_id==id||g.away_team_id==id).sort((a,b)=>Date.parse(b.start_at)-Date.parse(a.start_at));
 $("club-summary").innerHTML=clubSummary(games,id,s);
 const draw=()=>drawSquad(games,id);
 $("roster-sort").onchange=draw;$("roster-mode").onchange=draw;draw();
 const todo=games.filter(g=>reportFor(g)?.game_state_key!=="finished");
 for(let i=0;i<todo.length&&active();i+=5){
  $("club-loading").textContent="Загружаем протоколы…";
  try{await reports(todo.slice(i,i+5),true)}catch{}
  if(active())draw();
 }
 if(active())$("club-loading").innerHTML=games.length<s.played||games.some(g=>!reportFor(g))?'Часть данных временно недоступна. <button data-club="'+id+'">Повторить</button>':"";
}
function scoreChanged(area, match, score) {
  if (!score || !match || !["live","finished"].includes(match.status)) return "";
  const key = area + ":" + match.id;
  const previous = state.seenScores.get(key);
  state.seenScores.set(key, score);
  return previous !== undefined && previous !== score ? "score-updated" : "";
}

function animateOnce(element, className) {
  if (!element) return;
  element.classList.remove(className);
  void element.offsetWidth;
  element.classList.add(className);
  element.addEventListener("animationend", () => element.classList.remove(className), {once:true});
}

function scheduleCard(match) {

  const finished = match.status === "finished";
  const live = recentScore(match);
  const score = finished ? `${match.home_score} : ${match.away_score}` : live ? `${live.home_score} : ${live.away_score}` : "— : —";
  const periods = {1:"1-й период",10:"Первый перерыв",2:"2-й период",20:"Второй перерыв",3:"3-й период",30:"Перерыв",4:"Овертайм",5:"Буллиты"};
  const liveStatus = live ? "LIVE · " + (periods[live.period] || "В процессе") : displayStatus(match);

  return `
    <article class="card">
      <div class="match-header">
        <span>${timeLabel(match.start_at)} МСК</span>
        <span>${esc(liveStatus)}</span>
      </div>

      <div class="match-teams">
        ${teamCard(match.home_team_id, false, match.away_team_id)}
        <div>
          <div class="score ${scoreChanged("schedule",match,live ? score : "")}">${esc(score)}</div>
          <div class="muted">
            ${finished ? esc(RESULT_METHODS[match.finish_type]) : ""}
          </div>
        </div>
        ${teamCard(match.away_team_id, false, match.home_team_id)}
      </div>


      <button class="save-button" data-match-details="${Number(match.id)}">Подробнее</button>
    </article>
  `;
}

function renderSchedule() {

  const date = $("schedule-date").value;
  const team = $("schedule-team").value;
  const status = $("schedule-status").value;

  const matches = state.matches.filter(m => {

    if (dateKey(m.start_at) !== date) return false;

    if (
      team !== "all" &&
      Number(m.home_team_id) !== Number(team) &&
      Number(m.away_team_id) !== Number(team)
    ) return false;

    if (status === "scheduled" && !canPredict(m)) return false;

    if (
      status !== "all" &&
      status !== "scheduled" &&
      m.status !== status
    ) return false;

    return true;
  });

  $("schedule-list").innerHTML = matches.length
    ? matches.map(scheduleCard).join("")
    : empty("На выбранную дату нет загруженных матчей.");
}

function shiftDate(days) {

  const value = $("schedule-date").value || dateKey();

  const date = new Date(value + "T12:00:00Z");

  date.setUTCDate(date.getUTCDate() + days);

  $("schedule-date").value =
    date.toISOString().slice(0, 10);

  renderSchedule();
}

// Турнирная таблица КХЛ

function renderStandings() {

  const rows = [...state.stats.values()]
    .filter(s =>
      state.teams.get(Number(s.team_id))?.conference ===
      state.conference
    )
    .sort((a, b) => a.rank - b.rank);

  if (!rows.length) {
    $("standings-table").innerHTML =
      empty("Статистика пока недоступна.");
    return;
  }

  $("standings-table").innerHTML = `
    <table>
      <thead>
        <tr>
          <th>№</th>
          <th>Команда</th>
          <th>И</th>
          <th>В</th>
          <th>П</th>
          <th>О</th>
          <th>Последние 5</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map(s => {

          const team = state.teams.get(Number(s.team_id));

          return `
            <tr>
              <td class="${s.rank <= 8
                ? "playoff-rank"
                : "outside-rank"}">
                ${s.rank}
              </td>
              <td>
                <button type="button" data-club="${Number(s.team_id)}" class="team-cell">
                  ${teamLogo(team, true)}
                  ${esc(team?.name)}
                </button>
              </td>
              <td>${s.played}</td>
              <td class="win-text">${s.wins}</td>
              <td class="loss-text">${s.losses}</td>
              <td><strong>${s.points}</strong></td>
              <td>${formDots(s.team_id)}</td>
            </tr>
          `;
        }).join("")}
      </tbody>
    </table>
  `;
}

// Рейтинг игроков

let boardVersion = 0;
let playerView = null;

function closePlayer() {
  boardVersion++;
  playerView = null;
  document.querySelector(".battle-rules").hidden = false;
  $("leaderboard-table").innerHTML = "";
  $("leaderboard-table").classList.add("table-wrapper");
}

let ownView = null;

function dayTotal(games) {
  const scored = games.filter(g => g.points != null);
  return scored.length ? scored.reduce((sum,g) => sum + Number(g.points),0) : "—";
}

function pointsReason(g) {
  if (g.points == null || g.match?.status !== "finished") return "";
  const points = Number(g.points);
  if (points === 0) return "Не угадал";
  if (points === 1) return "Только способ завершения";
  if (points === 10) return "Точный счёт и способ завершения";
  if (points === 8) return "Точный счёт";

  const m = g.match;
  const error = Math.abs(g.home_score - m.home_score) + Math.abs(g.away_score - m.away_score);
  const reasons = ["Победитель"];
  if (error === 1) reasons.push("ошибка в одну шайбу");
  else if (g.home_score - g.away_score === m.home_score - m.away_score) reasons.push("разница шайб");
  else if (g.home_score === m.home_score || g.away_score === m.away_score) reasons.push("шайбы одной команды");
  else if (error === 2) reasons.push("ошибка в две шайбы");
  if (pickMethod(g.finish_type) === pickMethod(m.finish_type)) reasons.push("способ завершения");
  return reasons.join(" · ");
}

function gameCard(g, compare = false) {
  const team = id => esc(state.teams.get(Number(id))?.name || "Команда");
  const m = g.match;
  const player = g.username ? `<span class="game-player">${esc(g.username)}</span>` : "";
  const ongoing = m.status === "live" || (m.status === "scheduled" && m.prediction_phase === "closed");
  const live = ongoing ? recentScore(m) : null;
  const actual = m.status === "finished" ? m : live;
  const score = actual && actual.home_score != null && actual.away_score != null
    ? `${esc(actual.home_score)}:${esc(actual.away_score)}` : "—:—";
  const periods = {1:"1-й период",10:"Первый перерыв",2:"2-й период",20:"Второй перерыв",3:"3-й период",30:"Перерыв",4:"Овертайм",5:"Буллиты"};
  const status = m.status === "finished"
    ? (RESULT_METHODS[m.finish_type] || "Матч завершён")
    : ongoing ? (live ? "LIVE · " + (periods[live.period] || "Матч в процессе") : "Матч в процессе · обновляем счёт") : displayStatus(m);
  return `<article class="player-game card result-card ${state.newPoints.has(Number(m.id)) ? "points-awarded" : ""}" data-game-id="${Number(m.id)}">
    <div class="result-header"><span>${esc(timeLabel(m.start_at))} МСК</span>${player}</div>
    <h3 class="game-clubs result-clubs">
      <span class="result-team">${teamLogo(state.teams.get(Number(m.home_team_id)), true)}<span>${team(m.home_team_id)}</span></span>
      <span class="result-match-score ${scoreChanged("prediction",m,live ? score : "")}">${score}</span>
      <span class="result-team"><span>${team(m.away_team_id)}</span>${teamLogo(state.teams.get(Number(m.away_team_id)), true)}</span>
    </h3>
    <div class="result-match-status">${esc(status)}</div>
    ${compare === true && state.predictions.has(Number(m.id)) ? `<div class="comparison-owner">Твой прогноз</div>` : ""}
    ${compare && !state.predictions.has(Number(m.id)) ? '<div class="muted">Приём прогнозов закрыт</div>' : resultRows(g)}
    ${compare === true && state.predictions.has(Number(m.id)) ? `<details class="rival-fold" data-rival-fold="${Number(m.id)}" ${state.openRivals.has(Number(m.id)) ? "open" : ""}><summary class="comparison-rival">Прогнозы соперников</summary><div data-closed data-opponent="${Number(m.id)}"></div></details>` : ""}
  </article>`;
}

function resultRows(g, opponent = "") {
  const missing = opponent && g.home_score == null;
  const score = x => `${esc(x.home_score)}:${esc(x.away_score)}<small>${esc((x === g ? METHODS[pickMethod(x.finish_type)] : RESULT_METHODS[x.finish_type]) || "")}</small>`;
  const m = g.match, reason = pointsReason(g);
  const ongoing = m.status === "live" || (m.status === "scheduled" && m.prediction_phase === "closed");
  const points = g.points == null ? "—" : String(Number(g.points));
  return `    <div class="player-line result-line">
      <div class="player-prediction">${opponent ? esc(opponent) : "Прогноз"}<b>${g.home_score != null ? score(g) : "—"}</b></div>
      <div class="result-points ${g.points == null ? "" : Number(g.points)>0 ? "result-points--win" : "result-points--zero"}">
        <span class="points-label">Очки</span><strong>${missing ? "—" : ongoing ? "Матч в процессе" : m.status === "scheduled" ? ("Прогноз зафиксирован") : esc(points)}</strong>${reason ? `<span>${esc(reason)}</span>` : ""}
      </div>
    </div>
`;
}

function personalPredictionStats(rows) {
  const matches = new Map(state.matches.map(m => [Number(m.id), m]));
  const teams = new Map();
  let total = 0, winners = 0, exact = 0;
  const dailyPoints = new Map();
  for (const row of rows) {
    const m = matches.get(Number(row.match_id));
    if (!m || m.status !== "finished" || row.points == null ||
        [row.home_score,row.away_score,m.home_score,m.away_score].some(x => x == null)) continue;
    total++;
    const day = dateKey(m.start_at);
    dailyPoints.set(day, (dailyPoints.get(day) || 0) + Number(row.points));
    if (Math.sign(Number(row.home_score)-Number(row.away_score)) === Math.sign(Number(m.home_score)-Number(m.away_score))) winners++;
    if (Number(row.home_score) === Number(m.home_score) && Number(row.away_score) === Number(m.away_score)) exact++;
    for (const id of [m.home_team_id,m.away_team_id]) {
      const key = Number(id), entry = teams.get(key) || {id:key,count:0,points:0};
      entry.count++; entry.points += Number(row.points); teams.set(key,entry);
    }
  }
  const ranked = [...teams.values()].sort((a,b) => b.points/b.count-a.points/a.count || a.id-b.id);
  const percentage = n => total ? (100*n/total).toLocaleString("ru-RU",{maximumFractionDigits:1})+"%" : "—";
  const formatTeam = item => `<li><strong>${esc(state.teams.get(item.id)?.name || "Команда")}</strong><span>${(item.points/item.count).toLocaleString("ru-RU",{maximumFractionDigits:2})} очк. · ${item.count} матч.</span></li>`;
  const top = list => list.length ? `<ol class="profile-team-list">${list.map(formatTeam).join("")}</ol>` : '<p class="muted">Пока нет данных</p>';
  const worst = [...ranked].sort((a,b) => a.points/a.count-b.points/b.count || a.id-b.id);
  const dayEntries = [...dailyPoints.entries()].sort((a,b) => b[1]-a[1] || b[0].localeCompare(a[0]));
  const averageDay = dayEntries.length ? (dayEntries.reduce((sum, [,points]) => sum + points, 0) / dayEntries.length).toLocaleString("ru-RU",{maximumFractionDigits:1}) : "—";
  const bestDay = dayEntries[0];
  const bestDate = bestDay ? bestDay[0].split("-").reverse().join(".") : "";
  return {records:records(rows),total,winners:percentage(winners),averageDay,bestDay:bestDay ? bestDay[1] : "—",bestDate,best:top(ranked.slice(0,3)),worst:top(worst.slice(0,3))};
}

function playerAvatar(username) {
  const female = String(username).trim().toLocaleLowerCase("ru-RU") === "жена";
  const portrait = female
    ? '<path opacity=".46" d="M32 10c-17 0-12 21-19 28 3 4 8 5 12 4l7-7 7 7c5 1 10-1 12-4-7-7-2-28-19-28Z"/><path d="M22 25q7-1 12-8 2 6 8 9c-1 8-5 13-10 13s-9-6-10-14Z"/>'
    : '<path opacity=".54" d="M20 26C16 13 26 10 33 11q7 1 11-2l-1 6q5 3 1 12l-12-7Z"/><path d="M21 24q7 0 14-5 2 4 8 5l-1 6q-1 6-10 9-9-3-10-9Z"/>';
  return `<span class="player-avatar ${female ? "avatar-female" : "avatar-male"}" aria-hidden="true">
    <svg viewBox="0 0 64 64" fill="currentColor">
      ${portrait}
      <path d="M12 54Q14 44 26 41Q32 47 38 41Q50 44 52 54Q32 69 12 54Z" opacity=".88"/>
      <path d="M15 52Q18 45 25 44" fill="none" stroke="white" stroke-width="1.5" stroke-linecap="round" opacity=".6"/>
    </svg>
  </span>`;
}

function drawPlayer(v = playerView) {
  if (!v) return;
  const { player: p, days, date } = v;
  const games = days?.get(date) || [];
  const played = Number(p.played_predictions);
  const stats = [
    ["Место", v.rank], ["Очки", Number(p.total_points)], ["Прогнозов", played]
  ];
  $(v.own ? "profile-content" : "leaderboard-table").innerHTML = `
    ${v.own ? "" : '<button data-back-board>К битве</button>'}
    <article class="player-panel card">
      <div class="muted">КХЛ · Сезон ${esc(CONFIG.SEASON)}</div>
      <div class="profile-identity">${playerAvatar(p.username)}<h3>${esc(p.username)}</h3></div>
      <div class="player-metrics">${stats.map(([label,value]) =>
        `<div><b>${value}</b><span class="muted">${label}</span></div>`).join("")}</div>
    ${v.personal ? `<section class="profile-analysis">
      <h3>Точность прогнозов</h3>
      <div class="profile-analysis-rates">
        <div><b>${v.personal.winners}</b><span>Угадано победителей</span></div>
        <div><b>${v.personal.averageDay}</b><span>Очков в день в среднем</span></div>
        <div><b>${v.personal.bestDay}</b><span>Лучший день${v.personal.bestDate ? " · " + v.personal.bestDate : ""}</span></div>
      </div>
      ${recordSummary(v.personal.records)}
      <div class="profile-team-stat team-best"><span>Топ-3 удачных команд</span>${v.personal.best}</div>
      <div class="profile-team-stat team-worst"><span>Топ-3 неудачных команд</span>${v.personal.worst}</div>
      <p class="muted">Команды сравниваются по среднему числу очков за прогноз. В расчёте учитывается каждый завершённый матч.</p>
    </section>` : ""}
    </article>
    ${v.own ? '<button data-logout>Выйти из аккаунта</button>' : ""}
  `;

}

async function loadPlayer(v, version) {
  const current = () => version === boardVersion && v === playerView && state.user?.id === v.viewer;
  drawPlayer(v);
  try {
    const rows = await playerPicks(state.user,v.player.user_id);
    if (!current()) return;
    v.personal = personalPredictionStats(rows);
    drawPlayer(v);
  } catch {
    if (current()) $("leaderboard-table").insertAdjacentHTML("beforeend",empty("Не удалось обновить точность прогнозов."));
  }
}

function populateDays(v, rows) {
  const matches = new Map(state.matches.map(m => [Number(m.id), m]));
  const days = new Map();
  for (const row of rows) {
    const match = matches.get(Number(row.match_id));
    if (!match) continue;
    const date = dateKey(match.start_at);
    if (!days.has(date)) days.set(date, []);
    days.get(date).push({...row, match});
  }
  for (const games of days.values()) {
    games.sort((a,b) => Date.parse(a.match.start_at) - Date.parse(b.match.start_at));
  }
  v.days = days;
  const dates = [...days.keys()].sort();
  if (!v.date) {
    const today = dateKey();
    v.date = v.own ? dates.filter(d => d <= today).pop() || dates[0] : dates.pop();
  }
  drawPlayer(v);
}

function rankedPlayers(userId) {
  return sharedRead("board:"+userId,()=>fetchBoard(userId));
}

async function fetchBoard(userId) {
  const rows = await readAll(() => state.db
    .rpc("game_board",{nick:state.user.username})
    .or(`season.eq.${CONFIG.SEASON},season.is.null`)
    .order("total_points", { ascending: false })
    .order("exact_predictions", { ascending: false })
    .order("username")
    .order("user_id"));

  if (state.user?.id !== userId) return;

  const unique = new Map();

  rows.forEach(row => {
    const previous = unique.get(row.user_id);
    if (!previous || row.season === CONFIG.SEASON) {
      unique.set(row.user_id, row);
    }
  });

  const players = [...unique.values()].sort((a, b) =>
    Number(b.total_points) - Number(a.total_points) ||
    Number(b.exact_predictions) - Number(a.exact_predictions) ||
    a.username.localeCompare(b.username, "ru")
  );

  return players;
}

async function renderLeaderboard() {
  const version = ++boardVersion;
  const element = $("leaderboard-table");
  const userId = state.user?.id;
  if (!userId) {
    element.innerHTML = empty("Войди, чтобы увидеть битву.");
    return;
  }
  const players = await rankedPlayers(userId);
  if (!players || version !== boardVersion) return;
  if (playerView) {
    const index = players.findIndex(p => p.user_id === playerView.player.user_id);
    if (index >= 0) {
      playerView.rank = index + 1;
      playerView.player = players[index];
      return loadPlayer(playerView, version);
    }
    closePlayer();
  }
  if (!players.length) {
    element.innerHTML = empty("Пока нет участников.");
    return;
  }

  const left = players.find(p => String(p.username).trim().toLocaleLowerCase("ru-RU") === "dimasta") || players.find(p => p.user_id === userId) || players[0];
  const right = players.find(p => String(p.username).trim().toLocaleLowerCase("ru-RU") === "жена" && p.user_id !== left.user_id) || players.find(p => p.user_id !== left.user_id);
  const maxPoints = Math.max(...players.map(p => Number(p.total_points)));
  const leaderIds = players.filter(p => Number(p.total_points) === maxPoints).map(p => String(p.user_id)).sort().join(",");
  const leadersChanged = state.leaderIds !== null && state.leaderIds !== leaderIds;
  state.leaderIds = leaderIds;
  const side = p => {
    if (!p) return '<div class="duel-player duel-empty">Ожидаем игрока</div>';
    const index = players.indexOf(p);
    return `<button type="button" data-player="${index}" class="duel-player ${p.user_id === userId ? "duel-own" : ""}" aria-label="Открыть профиль ${esc(p.username)}">
      ${Number(p.total_points) === maxPoints ? `<span class="duel-crown ${leadersChanged ? "crown-arrive" : ""}" aria-label="Лидер"><svg aria-hidden="true" viewBox="0 0 72 44"><path d="M7 33Q10 17 20 10Q33 0 52 6Q63 10 67 25L60 27Q57 18 49 18L55 32Z" fill="#df5261"/><path d="M9 31Q21 8 43 6Q31 13 28 29" fill="#f97979"/><path d="M47 15Q54 14 59 21L50 19Z" fill="#a73247"/><path d="M6 31Q28 23 54 30Q60 31 57 40Q55 43 49 41Q29 36 9 42Q1 43 3 35Z" fill="#f5fdff" stroke="#afd9ec"/><circle cx="64" cy="28" r="6.5" fill="#f6fdff"/><path d="M34 12v11m-5-8 10 5m-10 0 10-5" stroke="white" stroke-width="1.4" stroke-linecap="round"/></svg></span>` : '<span class="duel-crown" aria-hidden="true"></span>'}
      ${playerAvatar(p.username)}<strong class="duel-name">${esc(p.username)}${p.user_id === userId ? " (ты)" : ""}</strong>
      <span class="duel-points">${Number(p.total_points)}</span><small>очков</small>
      <span class="duel-details"><span>Прогнозы <b>${Number(p.played_predictions)}</b></span><span>Точные <b>${Number(p.exact_predictions)}</b></span></span>
    </button>`;
  };
  const extras = players.filter(p => p !== left && p !== right);
  element.innerHTML = `<div class="duel-card card"><div class="duel-sides">${side(left)}<span class="duel-versus">VS</span>${side(right)}</div></div>${extras.length ? '<h3>Другие игроки</h3><div class="duel-extra">'+extras.map(side).join("")+'</div>' : ""}`;
  if (right) {
    const panel = document.createElement("section");
    panel.className = "card duel-history";
    panel.textContent = "Сравниваем результаты…";



    element.append(panel);
    showDuel(panel, [left,right], version);
  }
  element.querySelectorAll("[data-player]").forEach(button => {
    button.onclick = () => {
      const index = Number(button.dataset.player);
      if (state.user?.id !== userId) return;
      const v = {player: players[index], rank: index + 1, viewer: userId};
      playerView = v;
      element.classList.remove("table-wrapper");
      boardVersion++;
      document.querySelector(".battle-rules").hidden = true;
      loadPlayer(v, boardVersion);
      element.scrollIntoView({block:"nearest"});
    };
  });
}

// Личный профиль

async function renderProfile() {

  const element = $("profile-content");

  if (!state.user) {
    element.innerHTML = `
      <div class="card">
        <p>Введи свой никнейм, чтобы участвовать в игре.</p>
        <button class="primary" data-login>Войти</button>
      </div>
    `;
    return;
  }

  if (!state.profile) return;
  const userId = state.user.id;
  const v = {own:true, date:ownView?.date, rank:ownView?.rank || "—"};
  ownView = v;
  const rows = [...state.predictions.values()];
  const scored = rows.filter(r => r.points != null);
  v.personal = personalPredictionStats(rows);
  v.player = {
    username: state.profile.username,
    played_predictions: scored.length,
    total_points: scored.length ? dayTotal(scored) : 0,
    successful_predictions: scored.filter(r => Number(r.points)>0).length,
    exact_predictions: scored.filter(r => [8,10].includes(Number(r.points))).length
  };
  populateDays(v, rows);
  const players = await rankedPlayers(userId);
  if (!players || ownView !== v || state.tab !== "profile") return;
  const index = players.findIndex(p => p.user_id === userId);
  v.rank = index >= 0 ? index+1 : "—";
  if (index >= 0) v.player = players[index];
  drawPlayer(v);
}

function updateAccountButton() {}

function openAuth() {

  if (!state.db) {
    notice("Сначала необходимо подключить Supabase.", true);
    return;
  }

  $("auth-message").textContent = "";
  $("auth-dialog").showModal();
}

const nickKey = "khl.game.nick";
async function loginByNick(nick) {
  const {data,error} = await state.db.rpc("game_login",{nick});
  if (error) throw error;
  return data;
}
async function submitAuth(event) {
  event.preventDefault();
  const nick = $("username").value.trim();
  $("auth-submit").disabled = true;
  $("auth-message").textContent = "";
  try {
    const user = await loginByNick(nick);
    if (!user) throw new Error("Ник не найден. Проверь написание.");
    localStorage.setItem(nickKey,user.username);
    restoreNick = null;
    await applySession({user});
    if ($("notice").classList.contains("error")) await refresh();
    $("auth-dialog").close();
    $("username").value = "";
  } catch (error) {
    $("auth-message").textContent = /load failed|failed to fetch|network|abort/i.test(error.message)
      ? "Нет связи с сервером. Проверь сеть и попробуй ещё раз." : error.message;
  } finally {
    $("auth-submit").disabled = false;
  }
}

async function applySession(session) {

  const previousId = state.user?.id;
  state.user = session?.user || null;

  if (previousId !== state.user?.id) {
    closePlayer();
    ownView = null;
    $("profile-content").innerHTML = "";
    $("prediction-list").innerHTML = "";
    state.picksRevision++;
    state.drafts.clear();
    state.predictions.clear();
    duelDate = null;
    duelPeriod = "day";
    state.newPoints.clear();
    state.pointsLoadedFor = null;
    state.rivalsVersion++;
    state.profile = null;
  }

  updateAccountButton();

  await loadUserData();

  updateAccountButton();

  await renderCurrentTab();
}

// Навигация

// Daily digest from the verified match data. Keep pre-game form separate from results.
let insidePastLimit = 6, insideFutureLimit = 1, insideContent = "";
function insideCount(n, forms) {
  const tail = n % 100, last = n % 10;
  return n+" "+forms[tail>=11&&tail<=14?2:last===1?0:last>=2&&last<=4?1:2];
}
function insideDayLabel(day) {
  return dateLabel(day+"T12:00:00Z");
}
// Articles use only pre-game history or the actual game report. Load protocols
// on demand, not for every date in the feed.
const insidePlans = new Map(), insideAttempts = new Map();
let insideReportBusy = false;
function insideReady(m, live=false) {
  const d=reportFor(m);
  if(!d || !Array.isArray(d.goals)) return null;
  if(!live && d.game_state_key!=="finished") return null;
  return d;
}
function insidePlayerTotals(games,id,live=false) {
  const people=new Map();let count=0;
  for(const m of games) {
    const d=insideReady(m,live);
    if(!d)continue;
    count++;
    const team=Number(d.home.khl_id)===Number(id)?d.home:d.away;
    const add=(p,goal)=>{
      if(!p?.name)return;
      const key=String(p.name).trim().toLocaleLowerCase("ru");
      if(!key)return;
      const v=people.get(key)||{name:p.name,g:0,a:0};
      v[goal?"g":"a"]++;
      people.set(key,v);
    };
    for(const g of d.goals) {
      if(String(g.status_abbr).toLowerCase()==="шб"||Number(g.period)===5||g.author?.team_id==null||team.id==null||String(g.author.team_id)!==String(team.id))continue;
      add(g.author,true);
      for(const p of g.assistants||[])add(p,false);
    }
  }
  return {count,players:[...people.values()].sort((a,b)=>(b.g+b.a)-(a.g+a.a)||b.g-a.g||a.name.localeCompare(b.name,"ru"))};
}
function insideNumbers(games,id,live=false,limit=2) {
  const {count,players}=insidePlayerTotals(games,id,live);
  if(!count)return "";
  const rows=players.slice(0,limit).map(p=>'<div class="inside-player"><span>'+esc(p.name)+'</span><b>'+
    (p.g+p.a)+' оч. <small>('+p.g+'+'+p.a+')</small></b></div>').join("");
  return rows||'<p class="inside-quiet">Без результативных действий в доступных протоколах.</p>';
}
function insideArticleSection(title,body) {
  return body?'<section class="inside-article-section"><h4>'+title+'</h4>'+body+'</section>':"";
}
function insideReportStory(d,plan) {
  const m=plan.m, names=[m.home_team_id,m.away_team_id].map(id=>esc(state.teams.get(Number(id))?.name||"Команда"));
  const paragraphs=[];
  const periodKeys=["first_period","second_period","third_period","overtime"];
  const parts=periodKeys.map((k,i)=>{
    const match=String(d.scores?.[k]??"").match(/^\s*(\d+)\s*[:–-]\s*(\d+)\s*$/);
    return match?{i,h:+match[1],a:+match[2]}:null;
  });
  const goals=d.goals.filter(g=>g.status_abbr!=="шб"&&Number(g.period)!==5&&g.author?.name)
    .sort((a,b)=>Number(a.time)-Number(b.time));
  const opener=goals.find(g=>Number.isFinite(Number(g.time))&&g.time!=null);
  if(opener) {
    const index=[d.home,d.away].findIndex(t=>t.id!=null&&String(t.id)===String(opener.author.team_id));
    paragraphs.push("Первый гол — "+esc(opener.author.name)+(index>=0?" («"+names[index]+"»)":"")+".");
  }
  const third=parts[2];
  if(plan.phase==="final"&&parts.slice(0,3).every(Boolean)) {
    const firstTwo=[parts[0].h+parts[1].h,parts[0].a+parts[1].a];
    const win=Number(m.home_score)>Number(m.away_score)?0:1;
    const gap=firstTwo[win]-firstTwo[1-win], side=win?"Гости":"Хозяева", other=win?"хозяева":"гости";
    const before=firstTwo[win]+":"+firstTwo[1-win];
    if(gap<0) paragraphs.push(side+" уступали "+before+" после двух периодов, но сумели отыграться"+(m.finish_type==="reg"?" и выйти вперёд.":"."));
    else if(gap>1&&Math.abs(m.home_score-m.away_score)===1&&m.finish_type==="reg") paragraphs.push(side+" вели "+before+" к началу третьего периода. За последние двадцать минут "+other+" сократили отставание до одной шайбы, но сравнять счёт не успели.");
    else if(gap>0&&["ot","so"].includes(m.finish_type)) paragraphs.push(side+" вели "+before+" после двух периодов, но "+other+" перевели игру в овертайм.");
    else if(!gap) paragraphs.push("К третьему периоду счёт был равным — "+before+"."+(third.h!==third.a?" "+side+" выиграли решающий отрезок "+Math.max(third.h,third.a)+":"+Math.min(third.h,third.a)+".":""));
    else paragraphs.push(side+" вели "+before+" после двух периодов и удержали преимущество.");
    const winnerId=[d.home,d.away][win].id;
    const deciding=goals.filter(g=>winnerId!=null&&String(g.author.team_id)===String(winnerId))[Math.min(+m.home_score,+m.away_score)];
    if(deciding&&m.finish_type!=="so"&&goals.length===Number(m.home_score)+Number(m.away_score)&&deciding!==opener)
      paragraphs.push("Автор победной шайбы — "+esc(deciding.author.name)+".");
  } else if(parts.some(Boolean)) {
    paragraphs.push("Счёт по периодам (хозяева : гости): "+parts.filter(Boolean).map(p=>["1-й","2-й","3-й","ОТ"][p.i]+" — "+p.h+":"+p.a).join(", ")+".");
  }
  const stats=[
    ["Броски в створ",d.home.shots,d.away.shots],
    ["Голы в большинстве",d.home.ppg,d.away.ppg]
  ].filter(([,h,a])=>h!=null&&a!=null&&h!==""&&a!==""&&Number.isFinite(Number(h))&&Number.isFinite(Number(a)));
  const box=stats.length?'<div class="inside-story-stats"><div class="inside-compare"><b>'+names[0]+'</b><span></span><b>'+names[1]+'</b></div>'+
    stats.map(([label,h,a])=>'<div class="inside-compare"><strong>'+esc(h)+'</strong><span>'+label+'</span><strong>'+esc(a)+'</strong></div>').join("")+'</div>':"";
  return insideArticleSection(plan.phase==="final"?"Как прошла игра":"Ход встречи",
    (paragraphs.length?'<p>'+paragraphs.join(" ")+'</p>':"")+box);
}
function insideReportHTML(plan) {
  const m=plan.m, live=plan.phase==="live";
  const ids=[m.home_team_id,m.away_team_id];
  if(plan.phase==="other")return "";
  if(plan.phase==="preview") {
    return insideArticleSection("Ключевые игроки",ids.map((id,i)=>{
      const sample=plan.samples[i], ready=sample.filter(g=>insideReady(g)).length;
      const title=esc(state.teams.get(Number(id))?.name||"Команда");
      const loading=sample.some(g=>!insideReady(g)&&insideAttempts.get(Number(g.id))?.pending);
      const streak=sample.length===3&&ready===3?insidePlayerTotals(sample,id).players.find(p=>sample.every(g=>insidePlayerTotals([g],id).players.some(x=>x.name===p.name))):null;
      const body=insideNumbers(sample,id)+(streak?'<p class="inside-source">'+esc(streak.name)+' набирает очки три матча подряд.</p>':"");
      return '<div class="inside-player-team"><b>'+title+'</b><small class="inside-coverage">'+
        (ready?"По "+ready+" из "+sample.length+" последних матчей":loading?"Загружаем протоколы…":"Нет доступных протоколов")+
        '</small>'+(body||'<p class="inside-quiet">'+(loading?"":"Пока нет данных о результативности.")+'</p>')+'</div>';
    }).join("")+'<p class="inside-source">Голы + передачи. Статистика прошлых игр, не заявка на матч.</p>');
  }
  const d=insideReady(m,live);
  if(!d) {
    const pending=insideAttempts.get(Number(m.id))?.pending;
    return insideArticleSection("Детали встречи",'<p class="inside-quiet">'+(pending?"Загружаем протокол…":"Протокол пока недоступен. Обзор основан на счёте и статусе матча.")+'</p>');
  }
  return insideReportStory(d,plan)+insideArticleSection("Кто отличился",ids.map(id=>
    '<div class="inside-player-team"><b>'+esc(state.teams.get(Number(id))?.name||"Команда")+'</b>'+insideNumbers([m],id,live)+'</div>'
  ).join("")+'<p class="inside-source">По протоколу КХЛ. Голы + передачи, без серии буллитов.</p>');
}
function insideVisibleReports() {
  if(state.tab!=="inside")return [];
  return [...$("inside-feed").querySelectorAll("[data-inside-day][open] [data-inside-match][open]")]
    .map(el=>({el,plan:insidePlans.get(el.dataset.insideMatch)})).filter(row=>row.plan);
}
function insideDayLeaders() {
  if(state.tab!=="inside")return [];
  const missing=[];
  for(const slot of $("inside-feed").querySelectorAll("[data-inside-day][open] [data-day-leaders]")){
    const games=slot.dataset.dayLeaders.split(",").map(id=>insidePlans.get(id)?.m);
    if(games.some(g=>!g))continue;
    const incomplete=games.filter(g=>!insideReady(g));
    if(incomplete.length){missing.push(...incomplete);slot.innerHTML="";continue}
    const candidates=[];
    for(const g of games)for(const id of [g.home_team_id,g.away_team_id]){
      const p=insidePlayerTotals([g],id).players[0];
      if(p)candidates.push({...p,club:state.teams.get(Number(id))?.name});
    }
    const best=candidates.sort((a,b)=>b.g+b.a-a.g-a.a||b.g-a.g)[0];
    if(best&&best.g+best.a>=2){
      const html='<div class="inside-fact"><b>Герой дня</b><p>'+esc(best.name)+' · '+esc(best.club)+' · '+(best.g+best.a)+' оч. ('+best.g+'+'+best.a+')</p></div>';
      if(slot.innerHTML!==html)slot.innerHTML=html;
    }
  }
  return missing;
}
function insidePaintReports() {
  insideDayLeaders();
  for(const {el,plan} of insideVisibleReports()) {
    const slot=el.querySelector(".inside-report");
    if(!slot)continue;
    const extra=el.querySelector(".inside-special");
    if(extra)extra.innerHTML=specialTeams(plan,[plan.m.home_team_id,plan.m.away_team_id]);
    const html=insideReportHTML(plan);
    if(slot.innerHTML!==html)slot.innerHTML=html;
  }
}
async function insideLoadReports() {
  if(state.tab!=="inside")return;
  paintDot();
  if(insideReportBusy||!state.db?.functions?.invoke){insidePaintReports();return}
  const queue=new Map();
  for(const {plan} of insideVisibleReports())for(const m of plan.requests){
    const id=Number(m.id),live=plan.phase==="live"&&id===Number(plan.m.id),cached=insideReady(m,live);
    const attempt=insideAttempts.get(id),now=Date.now();
    const finalUpgrade=!live&&attempt?.live&&reportFor(m)?.game_state_key!=="finished";
    if(attempt?.pending||(!finalUpgrade&&attempt&&now-attempt.at<(live?60000:300000)))continue;
    if(cached&&(!live||(Number.isFinite(Date.parse(cached.updated))&&now-Date.parse(cached.updated)<60000)))continue;
    queue.set(id,{m,live});
  }
  for(const m of insideDayLeaders()){
    const id=Number(m.id),attempt=insideAttempts.get(id);
    if(!queue.has(id)&&!attempt?.pending&&(!attempt||Date.now()-attempt.at>=300000))queue.set(id,{m,live:false});
  }
  const batch=[...queue.values()].slice(0,5);
  if(!batch.length){insidePaintReports();return}
  insideReportBusy=true;
  for(const {m,live} of batch)insideAttempts.set(Number(m.id),{at:Date.now(),pending:true,live});
  insidePaintReports();
  try{await reports(batch.map(x=>x.m),true)}catch{/* Existing scores remain visible. */}
  finally{
    for(const {m,live} of batch)insideAttempts.set(Number(m.id),{at:Date.now(),pending:false,live});
    insideReportBusy=false;
    insidePaintReports();
    if(state.tab==="inside")insideLoadReports();
  }
}
// Toggle bubbles inconsistently across browsers; use capture on native details.
document.addEventListener("toggle",event=>{
  if(event.target.matches(".week-recap")&&event.target.open)paintDot();
  if(event.target instanceof HTMLDetailsElement&&event.target.open&&
      (event.target.hasAttribute("data-inside-match")||event.target.hasAttribute("data-inside-day")))insideLoadReports();
},true);
let insideScroll=0;
const readNews=new Set();
try{for(const path of JSON.parse(localStorage.getItem("khl.news.seen")||"[]"))readNews.add(path)}catch{}
document.addEventListener("click",e=>{
  const link=e.target.closest("a[data-news-path]");
  if(!link)return;
  readNews.add(link.dataset.newsPath);
  try{localStorage.setItem("khl.news.seen",JSON.stringify([...readNews].slice(-200)))}catch{}
  document.querySelectorAll("a[data-news-path]").forEach(a=>{if(readNews.has(a.dataset.newsPath))a.classList.remove("fresh")});
});
function newsCard(x,el){
  const t=x.title, lower=t.toLowerCase();
  const category=/травм|дисквалиф|пропустит|поврежден|отстран/.test(lower)?"Потери состава":
    /контракт|обмен|переход|переш[ёе]л|покинул|подписал|трансфер/.test(lower)?"Трансферы":
    /тренер|назначен|отставк/.test(lower)?"Тренеры":
    /интервью|«.*».*—|: «/.test(lower)?"Интервью":
    /итоги|рекорд|статистик|лучши|сборн/.test(lower)?"Цифры и факты":"КХЛ";
  const clubs=[...state.teams.values()].filter(c=>c.name?.length>=3&&lower.includes(c.name.toLowerCase()));
  const related=clubs.some(c=>[...el.closest("[data-inside-day]").querySelectorAll("[data-inside-match]")].some(node=>{
    const m=insidePlans.get(node.dataset.insideMatch)?.m;
    return m&&[+m.home_team_id,+m.away_team_id].includes(+c.id);
  }));
  return '<a class="'+(readNews.has(x.path)?"":"fresh")+'" data-news-path="'+x.path+'" href="https://www.khl.ru'+x.path+'" target="_blank" rel="noopener noreferrer"><small>'+
    clubs.slice(0,2).map(c=>teamLogo(c,true)).join("")+category+" · "+x.day.slice(5).split("-").reverse().join(".")+(related?" · К играм дня":"")+'</small><span>'+esc(t)+' ↗</span>'+
    (x.brief?'<em>'+esc(x.brief)+'</em>':"")+'</a>';
}
function specialTeams(plan,ids){
  const sides=ids.map((id,i)=>{
    const games=plan.samples[i].map(m=>insideReady(m)).filter(Boolean);
    const pairs=games.map(d=>+d.home.khl_id===+id?[d.home,d.away]:[d.away,d.home]);
    return [0,1].map(side=>{
      const valid=pairs.map(pair=>pair[side]).filter(t=>t.ppc!=null&&t.ppg!=null&&+t.ppc>0&&+t.ppg>=0&&+t.ppg<=+t.ppc);
      const chances=valid.reduce((n,t)=>n+Number(t.ppc),0);
      const goals=valid.reduce((n,t)=>n+Number(t.ppg),0);
      return chances?Math.round(100*(side?chances-goals:goals)/chances):null;
    });
  });
  return ["Большинство","Меньшинство"].map((label,k)=>{
    const [a,b]=sides.map(s=>s[k]);
    if(a==null||b==null)return "";
    return '<div class="inside-compare"><strong>'+a+'%</strong><span>'+label+'</span><strong>'+b+'%</strong></div><div class="split-bars"><i style="width:'+a+'%"></i><i style="width:'+b+'%"></i></div>';
  }).join("");
}
// Public editorial copy only. Never read private picks from the editorial file.
let editorial=[],editorialUntil=0;
function paintEditorial(){
  for(const node of document.querySelectorAll("#inside-feed [data-editorial]")){
    const day=node.closest("[data-inside-day]").dataset.insideDay;
    const plan=insidePlans.get(node.dataset.editorial);
    const phase=plan?.phase||"day";
    const note=editorial.find(x=>x.day===day&&x.phase===phase&&
      (plan?x.match_id===Number(plan.m.id):x.match_id==null)&&
      (phase!=="preview"||Date.parse(plan.m.start_at)>Date.now())&&
      (phase!=="final"||x.score===plan.m.home_score+":"+plan.m.away_score));
    const html=note?'<b>Dot · '+({day:"Главное за день",preview:"За чем следить",final:"Что решило матч"})[phase]+'</b><p>'+esc(note.text)+'</p><a href="'+esc(note.url)+'" target="_blank" rel="noopener noreferrer">Источник · КХЛ ↗</a>':"";
    if(node.innerHTML!==html)node.innerHTML=html;
  }
}
async function refreshEditorial(){
  paintEditorial();
  if(Date.now()<editorialUntil)return;
  editorialUntil=Date.now()+300000;
  try{
    const response=await fetch("./inside-dot.json",{cache:"no-cache",signal:AbortSignal.timeout(8000)});
    if(!response.ok)throw Error();
    const data=await response.json();
    if(data.version!==1||!Array.isArray(data.items))throw Error();
    editorial=data.items.slice(0,250).filter(x=>x&&["day","preview","final"].includes(x.phase)&&
      typeof x.text==="string"&&x.text.trim()&&x.text.length<=420&&typeof x.url==="string"&&
      /^https:\/\/(?:[a-z0-9-]+\.)*khl\.ru\/[a-zA-Z0-9_./?=&%-]+$/.test(x.url)&&
      (x.phase!=="day"||x.day<=dateKey()));
    paintEditorial();
  }catch{editorialUntil=Date.now()+60000}
}
const digestDot={user:null,until:0,rows:[]};
function paintDot(){
  const user=state.user;
  if(user!==digestDot.user){digestDot.user=user;digestDot.rows=[];digestDot.until=0}
  const visible=[...document.querySelectorAll("#inside-feed [data-inside-day][open] [data-inside-match][open] [data-dot-review],#inside-feed .week-recap[open] [data-dot-review]")];
  for(const slot of visible){
    slot.replaceChildren();
    if(!user?.username)continue;
    const ids=new Set(slot.dataset.dotReview.split(",").map(Number));
    const rows=digestDot.rows.filter(p=>ids.has(+p.match_id)&&state.predictions.has(+p.match_id)&&p.points!=null);
    if(!rows.length)continue;
    const p=rows[0],match=insidePlans.get(String(p.match_id))?.m;
    const week=slot.closest(".week-recap");
    if(!week&&match?.status!=="finished")continue;
    const line=week?"Dot в твоих матчах · "+rows.reduce((n,x)=>n+Number(x.points),0)+" очк. за "+insideCount(rows.length,["игру","игры","игр"]):
      "Dot · "+p.home_score+":"+p.away_score+" · "+p.points+" очк. — "+pointsReason({...p,match});
    slot.textContent=line;
    if(week){
      const games=new Map(state.matches.map(m=>[Number(m.id),m]));
      const sample=rows.filter(r=>games.get(+r.match_id)?.status==="finished");
      if(sample.length===rows.length){
        const winners=sample.filter(r=>{
          const m=games.get(+r.match_id);
          return (r.home_score>r.away_score)===(m.home_score>m.away_score);
        }).length;
        const exact=sample.filter(r=>[8,10].includes(+r.points)).length;
        slot.append(document.createElement("br"),"Победителей угадано "+winners+" из "+rows.length+" · Точных счетов "+exact);
      }
    }
  }
  if(!visible.length||!user?.username||Date.now()<digestDot.until)return;
  digestDot.until=Date.now()+120000;
  dotPicks(user).then(rows=>{if(user===state.user&&user===digestDot.user){digestDot.rows=rows;paintDot()}}).catch(()=>{});
}

let newsUntil=0,newsLoading=false,newsFailed=false;
const newsItems=new Map();
function paintNews(){
  const today=dateKey();
  for(const el of document.querySelectorAll("#inside-feed .daily-news[open]")){
    const day=el.closest("[data-inside-day]").dataset.insideDay;
    const unique=new Set();
    const rows=[...newsItems.values()].filter(x=>x.day<=today&&(day>today?x.day>=dayOffset(today,-3):x.day===day))
      .sort((a,b)=>b.path.localeCompare(a.path)).filter(x=>{
        const key=x.title.toLowerCase().replace(/[^а-яёa-z0-9]/g,"");
        if(unique.has(key))return false;
        unique.add(key);return true;
      }).slice(0,5);
    const links=rows.map(x=>newsCard(x,el)).join("");
    const html=links||'<p>'+(newsLoading?"Загружаем новости…":newsFailed?"Лента временно недоступна.":"В ленте пока нет публикаций за эту дату.")+'</p>';
    const slot=el.querySelector(".news-list");
    if(slot.innerHTML!==html)slot.innerHTML=html;
  }
}
async function refreshNews(){
  if(state.tab!=="inside"||!document.querySelector("#inside-feed [data-inside-day][open] .daily-news[open]"))return;
  if(newsLoading||Date.now()<newsUntil){paintNews();return}
  newsLoading=true;
  paintNews();
  try{
    const {data,error}=await state.db.functions.invoke("khl-news",{body:{}});
    if(error||!Array.isArray(data?.rows)||!data.rows.length)throw Error();
    for(const {path,title,brief} of data.rows){
      const parts=typeof path==="string"&&path.match(/^\/news\/(\d{4})\/(\d{2})\/(\d{2})\/\d+\.html$/);
      if(parts&&typeof title==="string"&&title.trim())newsItems.set(path,{day:parts.slice(1).join("-"),path,title:title.trim().slice(0,160),brief:typeof brief==="string"&&brief.trim()!==title?brief.trim().slice(0,190):""});
    }
    newsFailed=false;
  }catch{newsFailed=true}
  finally{newsLoading=false;newsUntil=Date.now()+(newsFailed?60000:600000);paintNews()}
}
document.addEventListener("toggle",e=>{
  if(e.target.open&&e.target.matches(".daily-news,[data-inside-day]"))refreshNews();
},true);
function renderInside() {
  const feed = $("inside-feed");
  const today = dateKey();
  const open = new Map([...feed.querySelectorAll("[data-inside-day]")].map(el=>[el.dataset.insideDay,el.open]));
  const factorsOpen=new Set([...feed.querySelectorAll(".inside-factors[open]")].map(el=>el.closest("[data-inside-match]").dataset.insideMatch));
  const newsOpen=new Set([...feed.querySelectorAll(".daily-news[open]")].map(el=>el.closest("[data-inside-day]").dataset.insideDay));
  const matchOpen = new Set([...feed.querySelectorAll("[data-inside-match][open]")].map(el=>el.dataset.insideMatch));
  insidePlans.clear();
  const name = id => esc(state.teams.get(Number(id))?.name || "Команда");
  const pair = m => name(m.home_team_id)+" — "+name(m.away_team_id);
  const score = m => Number(m.home_score)+":"+Number(m.away_score);
  const finished = m => m.status==="finished"&&m.home_score!=null&&m.away_score!=null;
  const freshLive = m => !["finished","cancelled","postponed"].includes(m.status)&&m.live&&
    m.live.home_score!=null&&m.live.away_score!=null&&Date.now()-Date.parse(m.live.observed_at)<900000;
  const scheduled = m => m.status==="scheduled"&&Date.parse(m.start_at)>Date.now();
  const known = new Set(state.matches.map(m=>Number(m.id)));
  const all = new Map((state.historyRows||[])
    .filter(m=>m.id!=null&&Number.isFinite(Date.parse(m.start_at))).map(m=>[Number(m.id),m]));
  for(const m of state.matches)if(m.id!=null&&Number.isFinite(Date.parse(m.start_at))){
    const prev=all.get(Number(m.id));
    all.set(Number(m.id),{...prev,...m,event_id:m.event_id??prev?.event_id});
  }
  const matches = [...all.values()].sort((x,y)=>Date.parse(x.start_at)-Date.parse(y.start_at));
  if (!matches.length&&!state.scheduleLoaded) {
    insideContent = "";
    feed.innerHTML = empty("Сводки появятся после загрузки расписания.");
    return;
  }
  const byDay = new Map([[today,[]]]);
  const done = matches.filter(finished).reverse();
  for (const m of matches) {
    const day=dateKey(m.start_at);
    if (!byDay.has(day)) byDay.set(day,[]);
    byDay.get(day).push(m);
  }
  const past = [...byDay.keys()].filter(d=>d<today).sort().reverse();
  const future = [...byDay.keys()].filter(d=>d>today).sort();
  const startOpen = byDay.get(today).length ? today : future[0]||past[0]||today;
  const goals = m => Number(m.home_score)+Number(m.away_score);
  const diff = m => Math.abs(Number(m.home_score)-Number(m.away_score));
  const winning = m => Number(m.home_score)>Number(m.away_score)?m.home_team_id:m.away_team_id;
  const hasTeam = (m,id) => Number(m.home_team_id)===Number(id)||Number(m.away_team_id)===Number(id);
  const isWinner = (m,id) => Number(m.home_score)!==Number(m.away_score)&&Number(winning(m))===Number(id);
  function recent(id,m) {
    return done.filter(g=>hasTeam(g,id)&&dateKey(g.start_at)<dateKey(m.start_at)).slice(0,5);
  }
  function formStats(id,list) {
    const home=g=>Number(g.home_team_id)===Number(id);
    const wins=list.filter(g=>isWinner(g,id)).length;
    const gf=list.reduce((n,g)=>n+Number(home(g)?g.home_score:g.away_score),0);
    const ga=list.reduce((n,g)=>n+Number(home(g)?g.away_score:g.home_score),0);
    return {wins,gf,ga,n:list.length};
  }
  const stories=new Map();
  function story(m){
    if(stories.has(m.id))return stories.get(m.id);
    const ids=[m.home_team_id,m.away_team_id],choices=[];
    const add=(weight,text)=>choices.push({weight,text});
    const prior=done.filter(g=>dateKey(g.start_at)<dateKey(m.start_at));
    const meetings=prior.filter(g=>ids.every(id=>hasTeam(g,id)));
    const close=meetings.filter(g=>diff(g)===1).length;
    if(close>=2&&close===meetings.length)add(8,"Каждая из "+close+" предыдущих встреч этих команд закончилась с разницей в одну шайбу. Удастся ли кому-то оторваться на этот раз?");
    const form=ids.map(id=>formStats(id,recent(id,m)));
    ids.forEach((id,i)=>{
      const games=prior.filter(g=>hasTeam(g,id));
      const streak=games.findIndex(g=>!isWinner(g,id));
      const wins=streak<0?games.length:streak;
      const team="«"+name(id)+"»",opp="«"+name(ids[1-i])+"»";
      if(wins>=3)add(5+wins,"Команда "+team+" выиграла "+insideCount(wins,["матч","матча","матчей"])+" подряд. Удастся ли сопернику прервать серию?");
      if(games.length&&dateKey(games[0].start_at)===dayOffset(dateKey(m.start_at),-1))add(7,"Для команды "+team+" это вторая игра за два дня. Хватит ли сил на третий период?");
      const f=form[i],o=form[1-i];
      if(f.n===5&&o.n===5&&f.gf>=15&&o.ga<=10)add(9,"За пять игр команда "+team+" забросила "+insideCount(f.gf,["шайбу","шайбы","шайб"])+", а команда "+opp+" за свои пять игр пропустила в среднем "+numFmt(o.ga/5)+" за матч. Чья игра возьмёт верх?");
      if(f.n===5&&o.n===5&&f.wins>o.wins)add(3,"По победам за последние пять игр впереди "+team+" — "+f.wins+" против "+o.wins+".");
    });
    if(meetings.length&&diff(meetings[0])>=3)add(6,"В прошлой встрече разница составила "+insideCount(diff(meetings[0]),["шайбу","шайбы","шайб"])+". Сможет ли команда «"+name(isWinner(meetings[0],ids[0])?ids[1]:ids[0])+"» взять реванш?");
    if(form.every(f=>f.n===5))add(2,"За пять последних игр хозяева забросили "+insideCount(form[0].gf,["шайбу","шайбы","шайб"])+", гости — "+form[1].gf+".");
    const pick=choices.sort((a,b)=>b.weight-a.weight)[0]||{weight:0,text:""};
    stories.set(m.id,pick);
    return pick;
  }
  function preview(m,samples) {
    const ids=[m.home_team_id,m.away_team_id], forms=ids.map((id,i)=>formStats(id,samples[i]));

    const factor=story(m);
    const lead=factor.text||"В центре внимания — встреча «"+name(ids[0])+"» и «"+name(ids[1])+"».";
    const venue=ids.map((id,i)=>done.filter(g=>dateKey(g.start_at)<dateKey(m.start_at)&&Number(i?g.away_team_id:g.home_team_id)===+id).slice(0,5));
    const stats=ids.map(id=>state.stats.get(+id));
    const places=stats.map(t=>Number(t?.rank));
    const rest=ids.map((id,i)=>{
      const last=matches.filter(g=>hasTeam(g,id)&&dateKey(g.start_at)<dateKey(m.start_at)&&!["cancelled","postponed"].includes(g.status)).at(-1);
      return last?Math.max(0,Math.round((Date.parse(dateKey(m.start_at))-Date.parse(dateKey(last.start_at)))/86400000)-1):null;
    });
    const compare=(label,values)=>'<div class="inside-compare"><strong>'+values[0]+'</strong><span>'+label+'</span><strong>'+values[1]+'</strong></div>';
    const compareBox='<details class="inside-factors"'+(factorsOpen.has(String(m.id))?" open":"")+'><summary>Факторы матча<span class="inside-match-chevron"></span></summary><div class="inside-story-stats"><div class="inside-compare"><b>'+name(ids[0])+'</b><span></span><b>'+name(ids[1])+'</b></div>'+
      (places.every(n=>n>0)?compare("Место в конференции",places):"")+
      (rest.every(n=>n!=null)?compare("Дни отдыха",rest):"")+
      (venue.every(v=>v.length)?compare("Победы дома / в гостях",venue.map((list,i)=>list.filter(g=>isWinner(g,ids[i])).length+"/"+list.length)):"")+
      '<div class="inside-special"></div></div><p class="inside-source">До 5 игр дома у хозяев и на выезде у гостей. Спецбригады — по доступным протоколам трёх последних игр.</p></details>';
    const sameConference=state.teams.get(+ids[0])?.conference&&state.teams.get(+ids[0])?.conference===state.teams.get(+ids[1])?.conference;
    const points=stats.map(t=>t?.points);
    const race=sameConference&&points.every(n=>n!=null)&&Math.abs(points[0]-points[1])<=2?
      points[0]===points[1]?'<p>У команд поровну очков в конференции.</p>':'<p>Разрыв в конференции сейчас — '+insideCount(Math.abs(points[0]-points[1]),["очко","очка","очков"])+'.</p>':"";
    const cards=ids.map((id,i)=>{
      const f=forms[i],list=samples[i];
      const bar=list.slice().reverse().map(g=>isWinner(g,id)?'<span class="won" title="Победа">В</span>':'<span class="lost" title="Поражение">П</span>').join("");
      return '<div class="inside-form-card"><b>'+name(id)+'</b>'+
        (f.n?'<div class="inside-form-badges">'+bar+'</div><strong>'+f.wins+' / '+f.n+' побед</strong><small>'+numFmt(f.gf/f.n)+' заб. · '+numFmt(f.ga/f.n)+' проп.</small>':'<small>Нет данных о форме</small>')+'</div>';
    }).join("");
    const meetings=done.filter(g=>hasTeam(g,ids[0])&&hasTeam(g,ids[1])&&dateKey(g.start_at)<dateKey(m.start_at));
    const last=meetings[0];
    const meeting=last?'<p>'+insideCount(meetings.length,["встреча","встречи","встреч"])+' в сезоне до этого матча. Победы: <b>'+name(ids[0])+' '+meetings.filter(g=>isWinner(g,ids[0])).length+' · '+name(ids[1])+' '+meetings.filter(g=>isWinner(g,ids[1])).length+'</b>.</p><p>Последняя игра — '+name(last.home_team_id)+' <b>'+score(last)+'</b> '+name(last.away_team_id)+', '+esc(insideDayLabel(dateKey(last.start_at)))+'.</p>':"";
    return insideArticleSection("Превью",'<p class="inside-lead">'+lead+'</p>'+race)+
      insideArticleSection("Форма команд",'<div class="inside-form-grid">'+cards+'</div><p class="inside-source">До 5 предыдущих игр · от более ранней к последней. Шайбы в среднем за игру.</p>')+
      insideArticleSection("Очные встречи",meeting)+compareBox;
  }
  function resultArticle(m,phase) {
    if(phase==="live"){
      const live=m.live;
      return insideArticleSection("Матч в процессе",'<p class="inside-lead">'+
        (freshLive(m)?'Текущий счёт — '+live.home_score+':'+live.away_score+'. '+gamePeriod(live.period)+'.':'Идёт игра, ожидаем обновления счёта.')+
        ' Обзор дополняется по мере поступления протокола.</p>');
    }
    if(phase==="other")return insideArticleSection("Статус",'<p>'+esc(displayStatus(m))+'.</p>');
    const winner=winning(m), loser=Number(winner)===Number(m.home_team_id)?m.away_team_id:m.home_team_id;
    const margin=diff(m),winnerScore=Math.max(Number(m.home_score),Number(m.away_score)),loserScore=Math.min(Number(m.home_score),Number(m.away_score));
    let lead="Победа команды «"+name(winner)+"» со счётом "+winnerScore+":"+loserScore+".";
    if(m.finish_type==="ot")lead+=" Всё решилось в овертайме.";
    else if(m.finish_type==="so")lead+=" Победитель определился в серии буллитов.";
    else if(m.finish_type==="reg")lead+=" Матч завершился в основное время.";
    if(!loserScore)lead+=" Команда «"+name(loser)+"» осталась без заброшенных шайб.";
    else if(margin>=3)lead+=" Разница — "+insideCount(margin,["шайба","шайбы","шайб"])+".";
    else if(margin===1&&m.finish_type==="reg")lead+=" Исход решила одна шайба.";
    return insideArticleSection("Итог матча",'<p class="inside-lead">'+lead+'</p><div data-dot-review="'+Number(m.id)+'"></div>');
  }
  function unit(label,value) {
    return '<div><b>'+esc(value)+'</b><span>'+esc(label)+'</span></div>';
  }
  function section(label,body) {
    return body?'<section class="inside-section"><h3>'+label+'</h3>'+body+'</section>':"";
  }
  function team(id) {
    return '<span class="inside-team">'+teamLogo(state.teams.get(Number(id)),true)+'<span>'+name(id)+'</span></span>';
  }
  function matchRow(m,featured) {
    let value, note, kind, phase;
    if(finished(m)){
      value=score(m);note=RESULT_METHODS[m.finish_type]||"Завершён";kind="final";phase="final";
    }else if(freshLive(m)||m.status==="live"){
      value=freshLive(m)?Number(m.live.home_score)+":"+Number(m.live.away_score):"—:—";note=freshLive(m)?"LIVE · "+gamePeriod(m.live.period):"LIVE";kind="live";phase="live";
    }else{
      value=timeLabel(m.start_at);note=displayStatus(m);kind="waiting";phase=m.status==="scheduled"?"preview":"other";
    }
    const id=String(Number(m.id)),samples=phase==="preview"?[recent(m.home_team_id,m),recent(m.away_team_id,m)]:[];
    const requests=phase==="preview"?samples.flatMap(list=>list.slice(0,3)):phase==="final"||phase==="live"?[m]:[];
    insidePlans.set(id,{m,phase,samples:samples.map(list=>list.slice(0,3)),requests});
    const details=phase==="preview"?preview(m,samples):resultArticle(m,phase);
    const link=known.has(Number(m.id))&&(phase==="final"||phase==="live");
    return '<details class="inside-game'+(featured?' featured':'')+'" data-inside-match="'+id+'"'+(matchOpen.has(id)?" open":"")+'><summary class="inside-match '+kind+'">'+
      '<span class="inside-clubs">'+(featured?'<span class="inside-pick">Матч дня</span>':'')+team(m.home_team_id)+team(m.away_team_id)+'</span><span class="inside-result"><b>'+esc(value)+'</b><small>'+esc(note)+'</small></span><span class="inside-match-chevron" aria-hidden="true"></span></summary>'+
      '<article class="inside-article"><div data-editorial="'+id+'"></div>'+details+'<div class="inside-report"></div>'+
      (link?'<button class="inside-report-link" type="button" data-match-details="'+Number(m.id)+'">Полный протокол <span aria-hidden="true">›</span></button>':"")+'</article></details>';
  }
  function factRows(results){
    if(!results.length)return "";
    const facts=[];
    for(const m of results){
      const id=winning(m),loser=Number(m.home_team_id)===Number(id)?m.away_team_id:m.home_team_id;
      const last=recent(loser,m);
      if(last.length===5&&last.every(g=>isWinner(g,loser)))facts.push(["Серия прервана","После как минимум пяти побед подряд команда «"+name(loser)+"» уступила в матче против «"+name(id)+"»."]);
    }
    const high=[...results].sort((a,b)=>goals(b)-goals(a))[0];
    if(results.length>1)facts.push(["Самая результативная встреча",pair(high)+" · "+score(high)]);
    const shut=results.find(m=>Math.min(+m.home_score,+m.away_score)===0);
    if(shut)facts.push(["Сухая победа",pair(shut)+" · "+score(shut)]);
    const extra=results.find(m=>["ot","so"].includes(m.finish_type));
    if(extra)facts.push([RESULT_METHODS[extra.finish_type],pair(extra)+" · "+score(extra)]);
    return facts.slice(0,2).map(([title,body])=>'<div class="inside-fact"><b>'+title+'</b><p>'+body+'</p></div>').join("");
  }
  function post(day) {
    const games=byDay.get(day);
    const results=games.filter(finished),live=games.filter(freshLive);
    const previews=games.filter(scheduled);
    const active=games.filter(m=>!["cancelled","postponed"].includes(m.status));
    const total=results.reduce((n,m)=>n+goals(m),0);
    const complete=active.length>0&&results.length===active.length;
    const date=day===today?"Сегодня · "+insideDayLabel(day):day===dayOffset(today,1)?"Завтра · "+insideDayLabel(day):insideDayLabel(day);
    let headline, meta;
    if(!games.length){
      headline="В расписании нет матчей";meta=future[0]?"Следующий игровой день · "+insideDayLabel(future[0]):"";
    }else if(complete){
      headline=insideCount(results.length,["матч","матча","матчей"])+" · "+insideCount(total,["шайба","шайбы","шайб"]);meta="Игровой день завершён";
    }else if(live.length||results.length){
      headline=insideCount(games.length,["матч","матча","матчей"])+" · "+results.length+" завершено";meta=live.length?"LIVE · "+live.length+" в игре":"Итоги обновляются";
    }else{
      headline=insideCount(games.length,["матч","матча","матчей"])+" по расписанию";
      meta=previews.length?"Первый матч в "+timeLabel(previews[0].start_at)+" МСК":active.length?"Ожидаются результаты":"Матчи перенесены или отменены";
    }
    const summary = '<summary class="inside-summary"><span class="inside-summary-text"><span class="inside-date">'+esc(date)+'</span><strong>'+esc(headline)+'</strong>'+(meta?'<span class="inside-meta'+(live.length?' inside-live':'')+'">'+esc(meta)+'</span>':"")+'</span><span class="inside-chevron" aria-hidden="true"></span></summary>';
    const news='<details class="daily-news"'+(newsOpen.has(day)?" open":"")+'><summary>Новости дня<span class="inside-match-chevron" aria-hidden="true"></span></summary><div class="news-list" aria-live="polite"></div><a class="news-source" href="https://www.khl.ru/news/" target="_blank" rel="noopener noreferrer">Все новости КХЛ ↗</a></details>';
    const facts=factRows(results)+(complete?'<div data-day-leaders="'+results.map(g=>Number(g.id)).join(",")+'"></div>':"");
    const pick=previews.length>1?[...previews].sort((a,b)=>story(b).weight-story(a).weight)[0]:null;
    const featured=pick&&story(pick).weight>=3?pick:null;
    let body;
    if(!games.length){
      const last=done.find(g=>dateKey(g.start_at)<today);
      const next=(byDay.get(future[0])||[]).filter(scheduled).sort((a,b)=>story(b).weight-story(a).weight)[0];
      body=(next?section("На что обратить внимание",'<div class="inside-fact"><b>'+pair(next)+'</b><p>'+story(next).text+'</p></div>'):"")+
        (last?section("Последний игровой день",factRows(byDay.get(dateKey(last.start_at)).filter(finished))):"")||'<p class="inside-empty">Ожидаем обновления календаря.</p>';
    }else{
      const stats=results.length?section("Цифры дня",'<div class="inside-metrics">'+unit("Завершено",results.length)+unit("Шайбы",total)+unit("Доп. время",results.filter(m=>["ot","so"].includes(m.finish_type)).length)+'</div>'):"";
      body=stats+section("Главные события",facts)+news+section("Матчи дня",games.map(m=>matchRow(m,m===featured)).join(""));
    }
    if(!games.length)body=news+body;
    return '<details class="inside-post card" data-inside-day="'+day+'"'+((open.has(day)?open.get(day):day===startOpen)?" open":"")+'>'+summary+'<div class="inside-body"><div data-editorial="day"></div>'+body+'</div></details>';
  }
  function group(label,days,limit,kind) {
    if(!days.length)return "";
    return '<h3 class="inside-group">'+label+'</h3>'+days.slice(0,limit).map(post).join("")+
      (days.length>limit?'<button class="inside-more" data-inside-more="'+kind+'">Ещё '+insideCount(Math.min(days.length-limit,7),["день","дня","дней"])+'</button>':"");
  }
  function weekly(){
    const end=periodStart(today,"week"),start=dayOffset(end,-7);
    const week=done.filter(m=>dateKey(m.start_at)>=start&&dateKey(m.start_at)<end);
    if(!week.length)return "";
    const records=new Map();
    for(const m of week)for(const id of [m.home_team_id,m.away_team_id]){
      const r=records.get(id)||{id,w:0,n:0,d:0};
      r.n++;r.w+=Number(isWinner(m,id));r.d+=isWinner(m,id)?diff(m):-diff(m);records.set(id,r);
    }
    const top=[...records.values()].sort((a,b)=>b.w-a.w||b.d-a.d)[0];
    const high=[...week].sort((a,b)=>goals(b)-goals(a))[0];
    const short=d=>d.split("-").reverse().slice(0,2).join(".");
    const key=start+"_"+end;
    const opened=feed.querySelector(".week-recap[open]")?.dataset.week===key;
    const item=(label,value)=>'<div class="inside-fact"><b>'+label+'</b><p>'+value+'</p></div>';
    return '<details class="week-recap card" data-week="'+key+'"'+(opened?" open":"")+'><summary>Итоги недели <small>'+short(start)+' — '+short(dayOffset(end,-1))+'</small><span class="inside-match-chevron"></span></summary><div class="weekly-body">'+
      item("За неделю",insideCount(week.length,["матч","матча","матчей"])+" · "+insideCount(week.reduce((n,m)=>n+goals(m),0),["шайба","шайбы","шайб"]))+
      item("Лидер по победам",name(top.id)+" · "+top.w+" из "+top.n)+item("Самая результативная игра",pair(high)+" · "+score(high))+
      '<div data-dot-review="'+week.map(m=>Number(m.id)).join(",")+'"></div></div></details>';
  }
  const html=post(today)+group("Ближайшие игровые дни",future,insideFutureLimit,"future")+weekly()+group("Архив сводок",past,insidePastLimit,"past");
  const content=html.replace(/ open(?=>)/g,"");
  if(insideContent!==content){feed.innerHTML=html;insideContent=content;}
  refreshEditorial();
  insideLoadReports();
  refreshNews();
}

async function renderCurrentTab() {

  switch (state.tab) {
    case "predictions":
      renderPredictions();
      break;
    case "inside":
      renderInside();
      loadSeasonHistory();
      break;
    case "season-page":
      renderSchedule();
      renderStandings();
      if(skActive()&&!skBusy&&skSchedule().map(m=>m.id).join(",")!==skKey)skLoad();
      break;
    case "leaderboard":
      await renderLeaderboard();
      break;
    case "profile":
      await renderProfile();
      break;
  }
}

function showTab(tab) {

  if (!document.getElementById(tab)?.classList.contains("page")) {
    return;
  }

  if (playerView) closePlayer();
  if (state.tab !== tab) {
    if(state.tab==="inside")insideScroll=window.scrollY;
    state.rivalsVersion++;
    boardVersion++;
    if (tab === "season-page") {
      $("player-stats").open = false;
      $("schedule").open = false;
      $("standings").open = true;
    }
  }
  state.tab = tab;

  document.querySelectorAll(".page").forEach(page => {
    page.hidden = page.id !== tab;
  });

  document.querySelectorAll("[data-tab]").forEach(button => {
    button.classList.toggle("active", button.dataset.tab === tab);
    if (button.dataset.tab === tab) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });

  renderCurrentTab().catch(error =>
    notice(error.message, true)
  );
}

// Обработчики интерфейса

document.addEventListener("click", async event => {

  const button = event.target.closest("button");
  if (!button) return;

  const data = button.dataset;
  if(data.clubClose!==undefined){$("club-dialog").close();return}
  if(data.club){openClub(Number(data.club));return}
  if (data.headToHead !== undefined) { showHeadToHead(Number(data.headToHead)); return; }
  if (data.closeHeadToHead !== undefined) { $("head-to-head-dialog").close(); return; }
  if (data.insideMore === "past" || data.insideMore === "future") {
    const existing = new Set([...$("inside-feed").querySelectorAll("[data-inside-day]")].map(el=>el.dataset.insideDay));
    if (data.insideMore === "past") insidePastLimit += 7;
    else insideFutureLimit += 7;
    renderInside();
    [...$("inside-feed").querySelectorAll("[data-inside-day]")].find(el=>!existing.has(el.dataset.insideDay))?.querySelector("summary").focus({preventScroll:true});
    return;
  }
  if (data.matchDetails !== undefined) { await showMatchDetails(Number(data.matchDetails)); return; }
  if (data.closeMatchDetails !== undefined) { matchDetailsRequest++; $("match-details-dialog").close(); return; }
  if (data.id && lockControls(Number(data.id))) return;

  if (data.backBoard !== undefined) {
    showTab("leaderboard");
    return;
  }
  if (data.tab) {
    showTab(data.tab);
    window.scrollTo(0, data.tab==="inside"?insideScroll:0);
  }

  if (data.conference) {

    state.conference = data.conference;

    document.querySelectorAll("[data-conference]")
      .forEach(b => {
        const active = b.dataset.conference === state.conference;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });

    renderStandings();
  }

  if (data.score !== undefined) {

    const id = Number(data.id);
    const draft = getDraft(id);
    const side = data.side;

    if (!["home", "away"].includes(side)) return;

    draft[side] = Math.max(
      0,
      Math.min(99, draft[side] + Number(data.score))
    );

    const element = $(`score-${id}-${side}`);
    if (element) element.textContent = draft[side];
    syncCard(id);
  }

  if (data.method && METHODS[data.method]) {

    const id = Number(data.id);

    getDraft(id).method = data.method;

    document.querySelectorAll(
      `[data-method][data-id="${id}"]`
    ).forEach(b => {
      const active = b.dataset.method === data.method;
      b.classList.toggle("active", active);
      b.setAttribute("aria-pressed", String(active));
    });
    syncCard(id);
  }

  if (data.save !== undefined) {
    await savePrediction(Number(data.save));
  }

  if (data.openMatch !== undefined) {

    const matchId = Number(data.openMatch);

    const match = state.matches.find(
      m => Number(m.id) === matchId
    );

    if (match) {
      state.predictionDate = dateKey(match.start_at);
    }

    showTab("predictions");

    requestAnimationFrame(() => {
      $(`match-${matchId}`)?.scrollIntoView({
        behavior: "smooth",
        block: "center"
      });
    });
  }

  if (data.login !== undefined) openAuth();

  if (data.logout !== undefined && state.db) {
    restoreNick = null;
    localStorage.removeItem(nickKey);
    await applySession(null);
  }
});


$("auth-form").addEventListener("submit", submitAuth);

$("auth-close").addEventListener("click", () =>
  $("auth-dialog").close()
);

$("prev-day").addEventListener("click", () => shiftDate(-1));
$("next-day").addEventListener("click", () => shiftDate(1));

$("today-button").addEventListener("click", () => {
  $("schedule-date").value = dateKey();
  renderSchedule();
});

["schedule-date", "schedule-team", "schedule-status"]
  .forEach(id => $(id).addEventListener("change", renderSchedule));

// Запуск приложения

async function init() {

  if (window.history && "scrollRestoration" in window.history) window.history.scrollRestoration = "manual";
  window.scrollTo?.(0, 0);
  $("season").textContent = CONFIG.SEASON;
  $("schedule-date").value = dateKey();

  if (
    !/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/
      .test(CONFIG.SUPABASE_URL) ||
    !CONFIG.SUPABASE_PUBLISHABLE_KEY
      .startsWith("sb_publishable_")
  ) {

    notice(
      "Приложение ожидает подключения Supabase. " +
      "Укажи Project URL и publishable key в config.js."
    );

    await renderCurrentTab();
    return;
  }

  if (!window.supabase) {
    notice("Не удалось загрузить библиотеку Supabase.", true);
    return;
  }

  state.db = window.supabase.createClient(
    CONFIG.SUPABASE_URL,
    CONFIG.SUPABASE_PUBLISHABLE_KEY,
    {auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
     global:{fetch:async (url,options)=>{
       const controller = new AbortController();
       const timer = setTimeout(()=>controller.abort(),15000);
       try { return await fetch(url,{...options,signal:controller.signal}); }
       finally { clearTimeout(timer); }
     }}}
  );

  restoreNick = localStorage.getItem(nickKey);
  window.addEventListener("online", refresh);
  setInterval(() => {
    if (!document.hidden && $("notice").classList.contains("error")) refresh();
  }, 15000);
  renderPredictions();
  await refresh();
  updateAccountButton();

  setInterval(() => {
    if (document.hidden || state.tab !== "predictions") return;
    updateShortcut();
    for (const el of document.querySelectorAll("[data-deadline]")) {
      const match = state.matches.find(m=>Number(m.id)===Number(el.dataset.deadline));
      if (match) el.textContent = deadlineLabel(match);
    }
  }, 10000);
  setInterval(() => { if (!document.hidden) refresh(); }, CONFIG.REFRESH_INTERVAL_MS);
  setInterval(() => {
    if (!document.hidden && (state.matches.some(m => m.status === "live" || m.status !== "finished" &&
        m.prediction_phase !== "closed" && Date.parse(m.start_at) <= Date.now() &&
        Date.now()-Date.parse(m.start_at)<7200000))) refresh();
    else if (!document.hidden && !state.busy && state.tab === "predictions") updateOpponents();
  }, 15000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
  });
}

init().catch(error =>
  notice("Ошибка запуска: " + error.message, true)
);

function shiftPredictionDate(days) {
  const today = dateKey();
  const {min,max} = predictionRange(today);
  const next = dayOffset(state.predictionDate || today, days);
  if (next < min || next > max) return;
  state.predictionDate = next;
  renderPredictions();
}

$("prediction-prev").addEventListener("click", () => {
  shiftPredictionDate(-1);
});

$("prediction-next").addEventListener("click", () => {
  shiftPredictionDate(1);
});

$("prediction-today").addEventListener("click", () => {
  state.predictionDate = dateKey();
  renderPredictions();
});
