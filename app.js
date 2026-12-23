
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
  predictionFilter: "all",
  rivalsVersion: 0,
  saving: new Set(),
  newPoints: new Set(),
  pointsLoadedFor: null
};

const METHODS = {
  reg: "Основное время",
  ot: "Овертайм",
  so: "Буллиты"
};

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

function dateKey(value = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: CONFIG.TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(value));

  const get = type =>
    parts.find(p => p.type === type)?.value;

  return `${get("year")}-${get("month")}-${get("day")}`;
}

function dateLabel(value) {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: CONFIG.TIMEZONE,
    day: "numeric",
    month: "long",
    weekday: "long"
  }).format(new Date(value));
}

function timeLabel(value) {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: CONFIG.TIMEZONE,
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(value));
}

function canPredict(match) {
  if (!["scheduled","live"].includes(match.status) || match.prediction_phase === "closed") return false;
  if (match.status === "scheduled" && Date.parse(match.start_at)>Date.now()) return true;
  // The server verifies the current period again on each live submission.
  return ["first","break","waiting"].includes(match.prediction_phase) ||
    (!match.prediction_phase && Date.now()-Date.parse(match.start_at)<90000);
}

function lockControls(id) {
  return state.saving.has(id) || state.predictions.get(id)?.edited;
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

  updateTeamFilter();
}

async function loadUserData() {

  const userId = state.user?.id;

  if (!userId) {
    state.profile = null;
    state.predictions.clear();
    return;
  }

  const predictions = await readAll(() => state.db.rpc("game_picks", {
    nick:state.user.username, player:userId
  }).order("match_id"));
  if (state.user?.id !== userId) return;
  state.profile = state.user;
  for (const p of predictions) {
    if (p.edited) state.drafts.delete(Number(p.match_id));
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

async function refresh() {

  if (!state.db || state.busy) return;

  state.busy = true;

  try {
    await loadPublicData();
    await loadUserData();
    await renderCurrentTab();
    notice("");
  } catch (error) {
    notice("Ошибка загрузки: " + error.message, true);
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


function showClubDetails(id, opponentId) {
  const team = state.teams.get(id), stats = state.stats.get(id);
  if (!team) return;
  const games = state.matches.filter(m => m.status === "finished" &&
    m.home_score != null && m.away_score != null &&
    (Number(m.home_team_id) === id || Number(m.away_team_id) === id))
    .sort((a,b) => Date.parse(b.start_at) - Date.parse(a.start_at));
  const home = games.filter(m => Number(m.home_team_id) === id);
  const away = games.filter(m => Number(m.away_team_id) === id);
  const wins = list => list.filter(m => Number(m.home_team_id) === id ?
    Number(m.home_score)>Number(m.away_score) : Number(m.away_score)>Number(m.home_score)).length;
  const rate = list => list.length ? Math.round(100*wins(list)/list.length)+"% · "+list.length+" матч." : "—";
  const avg = against => games.length ? (games.reduce((sum,m) => {
    const isHome = Number(m.home_team_id) === id;
    return sum + Number((isHome !== against) ? m.home_score : m.away_score);
  },0)/games.length).toLocaleString("ru-RU",{maximumFractionDigits:2}) : "—";
  const form = Array.isArray(stats?.last5) ? [...stats.last5] : [];
  const seriesGames = games;
  let streak = 0, kind = null;
  for (const m of seriesGames) {
    const win = Number(m.home_team_id) === id ? Number(m.home_score)>Number(m.away_score) : Number(m.away_score)>Number(m.home_score);
    if (kind === null) kind=win;
    if (kind !== win) break;
    streak++;
  }
  const formHtml = form.length ? formDots(id) : '<span class="muted">Нет данных</span>';
  const dates = games.length ? dateLabel(games[games.length-1].start_at)+" — "+dateLabel(games[0].start_at) : "нет завершённых матчей";
  const conference = team.conference === "east" ? "Восток" : team.conference === "west" ? "Запад" : "";
  const dialog = $("club-dialog");
  dialog.style.setProperty("--club-color",clubColor(id));
  $("club-dialog-content").innerHTML = `
    <div class="club-dialog-title">${teamLogo(team,true)}<div><h2 id="club-dialog-title">${esc(team.name)}</h2><span>${esc(conference)}</span></div></div>
    <div class="club-stats">
      <div><span>Место в конференции</span><b>${stats?.rank != null ? esc(stats.rank) : "—"}</b></div>
      <div><span>Последние 5 матчей</span>${formHtml}</div>
      <div><span>Победы дома</span><b>${rate(home)}</b></div>
      <div><span>Победы в гостях</span><b>${rate(away)}</b></div>
      <div><span>Забивает за матч</span><b>${avg(false)}</b></div>
      <div><span>Пропускает за матч</span><b>${avg(true)}</b></div>
      <div><span>Серия в доступных матчах</span><b>${streak ? streak + (kind ? " побед" : " поражений") : "—"}</b></div>
    </div>
    <p class="club-note">Домашние и гостевые победы, средние голы и серия рассчитаны по доступным матчам · ${games.length}. Период · ${esc(dates)}. Серия может продолжаться за пределами этого периода.</p>
    <button type="button" data-close-club class="club-close">Закрыть</button>`;
  dialog.showModal();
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
      <button type="button" class="club-open" data-club="${Number(teamId)}" ${opponentId ? `data-opponent="${Number(opponentId)}"` : ""} aria-label="Статистика команды ${esc(team?.name || "Команда")}">${teamLogo(team)}</button>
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
      method: saved?.finish_type ?? null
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
  const unchanged = p && d.home === p.home_score && d.away === p.away_score && d.method === p.finish_type;
  if (state.saving.has(id)) return ["busy", "Сохраняем…", "Отправка"];
  if (p?.edited) return ["saved","✓ Правка использована","✓ Сохранено"];
  if (unchanged) return ["saved", "✓ Осталась 1 правка", "✓ Сохранено"];
  if (p) return ["edited", "Использовать правку", "Есть изменения"];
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
    const p = state.predictions.get(id);
    matchMessage(id, mode === "edited" ?
      `В игре пока ${p.home_score}:${p.away_score} · ${METHODS[p.finish_type]}` : "");
  }
}

function predictionCard(match) {

  const id = Number(match.id);
  const draft = getDraft(id);
  const saved = state.predictions.get(id);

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

        <div class="muted">VS</div>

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

      <div class="muted" style="text-align:center;font-size:13px">Приём до начала 2-го периода</div>
      <button class="primary save-button"
              data-save="${id}"
              ${mode === "busy" || mode === "saved" ? "disabled" : ""}>${title}</button>

      <div id="message-${id}" role="status" class="match-message">${mode === "edited" ?
        `В игре пока ${saved.home_score}:${saved.away_score} · ${esc(METHODS[saved.finish_type])}` : ""}</div>
    </article>
  `;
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

  const allMatches = availableMatches(selectedDate);
  const matches = state.predictionFilter === "missing" && state.user ? allMatches.filter(m => !state.predictions.has(Number(m.id))) : allMatches;
  const closed = selectedDate > today ? [] : state.matches
    .filter(m => !canPredict(m) && dateKey(m.start_at) === selectedDate)
    .map(match => ({...state.predictions.get(Number(match.id)), match}));
  showPredictionCount(allMatches);
  document.querySelectorAll("[data-prediction-filter]").forEach(b => {
    const active = b.dataset.predictionFilter === state.predictionFilter;
    b.setAttribute("aria-pressed",String(active));
  });
  if (state.predictionFilter === "rivals") {
    renderRivalPredictions(selectedDate);
    return;
  }
  if (state.predictionFilter === "missing") {
    $("prediction-list").innerHTML = !state.user ? empty("Войди, чтобы увидеть матчи без твоего прогноза.") :
      matches.length ? matches.map(predictionCard).join("") : empty("На эту дату нет матчей без прогноза.");
    return;
  }
  state.rivalsVersion++;
  if (!matches.length && (closed.length || selectedDate < today)) {
    $("prediction-count").textContent = "Матчей: " + closed.length +
      (state.user ? " · Очки за день: " + dayTotal(closed) : "");
  }
  $("prediction-list").innerHTML = matches.map(predictionCard).join("") +
    (matches.length && closed.length ? "<h3>Приём прогнозов закрыт</h3>" : "") +
    closed.map(gameCard).join("") ||
    empty(selectedDate < today ? "На эту дату нет загруженных матчей." : "На эту дату нет доступных прогнозов.");
}

async function renderRivalPredictions(date) {
  const request = ++state.rivalsVersion, target = $("prediction-list"), user = state.user;
  if (!user) { target.innerHTML = empty("Войди, чтобы увидеть прогнозы соперников."); return; }
  const games = state.matches.filter(m => dateKey(m.start_at) === date &&
    (m.status === "finished" || m.prediction_phase === "closed") &&
    Date.parse(m.start_at) <= Date.now()).sort((a,b) => Date.parse(a.start_at)-Date.parse(b.start_at));
  if (!games.length) { target.innerHTML = empty("Прогнозы соперников появятся после закрытия приёма."); return; }
  target.innerHTML = empty("Загружаем прогнозы соперников…");
  try {
    const players = await rankedPlayers(user.id);
    if (!players || request !== state.rivalsVersion || state.predictionFilter !== "rivals" || state.user?.id !== user.id) return;
    const rivals = players.filter(p => p.user_id !== user.id);
    const results = await Promise.all(rivals.map(async player => ({
      player, rows: await readAll(() => state.db.rpc("game_picks",{nick:user.username,player:player.user_id}).order("match_id"))
    })));
    if (request !== state.rivalsVersion || state.predictionFilter !== "rivals" || state.user?.id !== user.id || state.predictionDate !== date) return;
    target.innerHTML = games.map(m => {
      const rows = results.flatMap(({player,rows}) => rows.filter(p => Number(p.match_id) === Number(m.id)).map(p => ({...p,username:player.username})));
      const name = id => esc(state.teams.get(Number(id))?.name || "Команда");
      return `<article class="card rivals-card"><div class="muted">${esc(timeLabel(m.start_at))} МСК · ${esc(displayStatus(m))}</div><h3>${name(m.home_team_id)} — ${name(m.away_team_id)}</h3>${rows.length ? rows.map(p => `<div class="rival-row"><span>${esc(p.username)}</span><strong>${esc(p.home_score)}:${esc(p.away_score)}</strong><span>${esc(METHODS[p.finish_type] || "")}</span>${p.points == null ? "" : `<b>${esc(p.points)} очк.</b>`}</div>`).join("") : '<p class="muted">У соперников нет прогнозов на этот матч.</p>'}</article>`;
    }).join("");
  } catch {
    if (request === state.rivalsVersion && state.predictionFilter === "rivals") target.innerHTML = empty("Не удалось загрузить прогнозы соперников. Попробуй обновить страницу.");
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

  if (state.saving.has(id)) return;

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
      "В ОТ и по буллитам разница должна быть в одну шайбу.",
      true
    );
    return;
  }

  const userId = state.user.id;
  const existing = state.predictions.get(id);
  if (existing?.edited || saveState(id)[0] === "saved") return;
  if (existing && !window.confirm("Сохранить " + draft.home + ":" + draft.away + " · " + METHODS[draft.method] + "? Это единственная правка.")) return;
  state.saving.add(id);
  syncCard(id);
  try {
    const result = await state.db.rpc("game_save", {
      nick:state.user.username, game:id, h:draft.home, a:draft.away,
      method:draft.method, is_edit:!!existing
    });
    if (result.error) throw result.error;

    if (state.user?.id !== userId) return;

    state.drafts.delete(id);
    state.predictions.set(id, result.data);
    if (state.tab === "predictions") {
      if (state.predictionFilter === "missing") renderPredictions();
      else showPredictionCount(availableMatches(state.predictionDate));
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
  return `<div class="schedule-prediction schedule-prediction--${result}"><span>Твой прогноз ${esc(p.home_score)}:${esc(p.away_score)} · ${esc(METHODS[p.finish_type] || "")}</span><strong>${label}${points}</strong></div>`;
}

let matchDetailsRequest = 0;
async function showMatchDetails(id) {
  const m = state.matches.find(x => Number(x.id) === id);
  if (!m) return;
  const request = ++matchDetailsRequest, dialog = $("match-details-dialog"), content = $("match-details-content");
  const name = teamId => esc(state.teams.get(Number(teamId))?.name || "Команда");
  const final = m.status === "finished", live = m.live && Date.now()-Date.parse(m.live.observed_at)<15*60000;
  const score = final ? esc(m.home_score)+":"+esc(m.away_score) : live ? esc(m.live.home_score)+":"+esc(m.live.away_score) : "— : —";
  content.innerHTML = `<h2 id="match-details-title">${name(m.home_team_id)} — ${name(m.away_team_id)}</h2><p class="match-detail-score">${score}</p><p class="muted">${esc(dateLabel(m.start_at))} · ${esc(timeLabel(m.start_at))} МСК · ${esc(displayStatus(m))}</p><div id="period-details" aria-live="polite">${final || live ? "Загружаем счёт по периодам…" : "Матч ещё не начался."}</div><div class="match-detail-row"><span>Броски</span><span>Нет данных</span></div><div class="match-detail-row"><span>Штрафы</span><span>Нет данных</span></div><p class="match-detail-note">Броски и штрафы пока не передаются подключённым источником.</p><button type="button" data-close-match-details class="club-close">Закрыть</button>`;
  if (!dialog.open) dialog.showModal();
  if (!final && !live) return;
  try {
    const {data,error} = await state.db.rpc("match_period_scores",{game_id:id});
    if (request !== matchDetailsRequest || !dialog.open) return;
    const target = $("period-details");
    if (error || !data) { target.textContent = "Счёт по периодам временно недоступен."; return; }
    const fields = [["first_period","1-й период"],["second_period","2-й период"],["third_period","3-й период"],["overtime","Овертайм"],["bullitt","Буллиты"]];
    const rows = fields.filter(([key]) => typeof data[key] === "string" && /^\d{1,2}:\d{1,2}$/.test(data[key]));
    target.innerHTML = rows.length ? rows.map(([key,label]) => `<div class="match-detail-row"><span>${label}</span><strong>${esc(data[key])}</strong></div>`).join("") : "Счёт по периодам пока недоступен.";
  } catch {
    if (request === matchDetailsRequest && dialog.open) $("period-details").textContent = "Счёт по периодам временно недоступен.";
  }
}

function scheduleCard(match) {

  const finished = match.status === "finished";
  const live = !finished && match.live && Date.now() - Date.parse(match.live.observed_at) < 15 * 60000 ? match.live : null;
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
          <div class="score">${esc(score)}</div>
          <div class="muted">
            ${finished ? esc(METHODS[match.finish_type]) : ""}
          </div>
        </div>
        ${teamCard(match.away_team_id, false, match.home_team_id)}
      </div>

      ${schedulePrediction(match)}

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
                <div class="team-cell">
                  <button type="button" class="club-open" data-club="${Number(s.team_id)}" aria-label="Статистика команды ${esc(team?.name || "Команда")}">${teamLogo(team, true)}</button>
                  ${esc(team?.name)}
                </div>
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
  $("leaderboard-table").innerHTML = "";
  $("leaderboard-table").classList.add("table-wrapper");
}

let ownView = null;

function dayTotal(games) {
  const scored = games.filter(g => g.points != null);
  return scored.length ? scored.reduce((sum,g) => sum + Number(g.points),0) : "—";
}

function gameCard(g) {
  const team = id => esc(state.teams.get(Number(id))?.name || "Команда");
  const score = g => `${esc(g.home_score)}:${esc(g.away_score)}
    <small>${esc(METHODS[g.finish_type])}</small>`;
  const m = g.match;
  return `<article class="player-game card">
    <div class="muted">${timeLabel(m.start_at)} МСК · ${esc(displayStatus(m))}</div>
    <h3 class="game-clubs">${teamLogo(state.teams.get(Number(m.home_team_id)), true)}<span>${team(m.home_team_id)} — ${team(m.away_team_id)}</span>${teamLogo(state.teams.get(Number(m.away_team_id)), true)}</h3>
    <div class="player-line">
      <div class="player-prediction">Прогноз<b>${g.home_score != null ? score(g) : "—"}</b></div>
      <div class="player-result">Результат<b>${m.status === "finished" ? score(m) : ["cancelled","postponed"].includes(m.status) ? "—" : "Ожидается"}</b></div>
      <div>Очки<b class="${g.points == null ? "" : Number(g.points) ? "win-text" + (state.newPoints.has(Number(g.match_id)) ? " points-awarded" : "") : "loss-text"}">${g.points == null ? "—" : Number(g.points)}</b></div>
    </div>
  </article>`;
}

function personalPredictionStats(rows) {
  const matches = new Map(state.matches.map(m => [Number(m.id), m]));
  const teams = new Map();
  let total = 0, winners = 0, exact = 0;
  for (const row of rows) {
    const m = matches.get(Number(row.match_id));
    if (!m || m.status !== "finished" || row.points == null ||
        [row.home_score,row.away_score,m.home_score,m.away_score].some(x => x == null)) continue;
    total++;
    if (Math.sign(Number(row.home_score)-Number(row.away_score)) === Math.sign(Number(m.home_score)-Number(m.away_score))) winners++;
    if (Number(row.home_score) === Number(m.home_score) && Number(row.away_score) === Number(m.away_score)) exact++;
    for (const id of [m.home_team_id,m.away_team_id]) {
      const key = Number(id), entry = teams.get(key) || {id:key,count:0,points:0};
      entry.count++; entry.points += Number(row.points); teams.set(key,entry);
    }
  }
  const ranked = [...teams.values()].sort((a,b) => b.points/b.count-a.points/a.count || a.id-b.id);
  const percentage = n => total ? (100*n/total).toLocaleString("ru-RU",{maximumFractionDigits:1})+"%" : "—";
  const teamText = (item, peers) => {
    if (!item) return "—";
    const tied = peers.filter(x => Math.abs(x.points/x.count-item.points/item.count)<1e-10);
    const names = tied.map(x => esc(state.teams.get(x.id)?.name || "Команда")).join(", ");
    return names + " · " + (item.points/item.count).toLocaleString("ru-RU",{maximumFractionDigits:2}) + " очк. в среднем · " + tied.map(x => x.count).join(", ") + " матчей";
  };
  return {total,winners:percentage(winners),exact:percentage(exact),best:teamText(ranked[0],ranked),worst:teamText(ranked[ranked.length-1],ranked)};
}

function drawPlayer(v = playerView) {
  if (!v || !v.days) return;
  const { player: p, days, date } = v;
  const dates = [...days.keys()].sort();
  const games = days.get(date) || [];
  const played = Number(p.played_predictions);
  const rate = played ? (100 * Number(p.successful_predictions) / played)
    .toLocaleString("ru-RU", {maximumFractionDigits: 1}) + "%" : "—";
  const stats = [
    ["Место", v.rank], ["Очки", Number(p.total_points)], ["Рассчитано", played],
    ["Точные", Number(p.exact_predictions)], ["С очками", rate]
  ];
  $(v.own ? "profile-content" : "leaderboard-table").innerHTML = `
    ${v.own ? "" : '<button data-back-board>← К рейтингу</button>'}
    <article class="player-panel card">
      <div class="muted">КХЛ · Сезон ${esc(CONFIG.SEASON)}</div>
      <h3>${esc(p.username)}</h3>
      <div class="player-metrics">${stats.map(([label,value]) =>
        `<div><b>${value}</b><span class="muted">${label}</span></div>`).join("")}</div>
    </article>
    ${v.own && v.personal ? `<article class="card profile-analysis">
      <h3>Точность прогнозов</h3>
      <div class="profile-analysis-rates">
        <div><b>${v.personal.winners}</b><span>Угадано победителей</span></div>
        <div><b>${v.personal.exact}</b><span>Точных счетов</span></div>
      </div>
      <p class="muted">Рассчитано по завершённым матчам · ${v.personal.total}</p>
      <div class="profile-team-stat"><span>Самая удачная команда</span><strong>${v.personal.best}</strong></div>
      <div class="profile-team-stat"><span>Самая неудачная команда</span><strong>${v.personal.worst}</strong></div>
      <p class="muted">Команды сравниваются по среднему числу очков за прогноз. В расчёте учитывается каждый завершённый матч.</p>
    </article>` : ""}
    ${!dates.length ? empty(v.own ? "У тебя пока нет прогнозов." : "Пока нет доступных прогнозов. Они появятся после начала второго периода.") : `
      <div class="player-dates">
        <button data-player-step="-1" aria-label="Предыдущий день с прогнозами"
          ${dates.some(d => d < date) ? "" : "disabled"}>‹</button>
        <input type="date" id="${v.own ? "own-date" : "player-date"}" aria-label="Дата прогнозов по Москве" value="${date}">
        <button data-player-step="1" aria-label="Следующий день с прогнозами"
          ${dates.some(d => d > date) ? "" : "disabled"}>›</button>
      </div>
      <div class="player-day"><span>${esc(dateLabel(date+"T12:00:00Z"))} · МСК</span>
        <strong>Очки за день · ${dayTotal(games)}</strong></div>
      ${games.length ? games.map(gameCard).join("") : empty("На эту дату нет доступных прогнозов.")}
    `}
    ${v.own ? '<button data-logout>Выйти из аккаунта</button>' : ""}
  `;
  if (v.own) {
    for (const game of games) state.newPoints.delete(Number(game.match_id));
  }
}

async function loadPlayer(v, version) {
  const rows = await readAll(() => state.db.rpc("game_picks", {
    nick:state.user.username,player:v.player.user_id
  }).order("match_id"));
  if (version !== boardVersion || v !== playerView || state.user?.id !== v.viewer) return;
  populateDays(v, rows);
}

function populateDays(v, rows) {
  const matches = new Map(state.matches.map(m => [Number(m.id), m]));
  const days = new Map();
  for (const row of rows) {
    const match = matches.get(Number(row.match_id));
    if (!match) continue;
    if (!v.own && ((match.status !== "finished" && match.prediction_phase !== "closed") ||
        !(Date.parse(match.start_at) <= Date.now()))) continue;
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

document.addEventListener("change", event => {
  const v = event.target.id === "own-date" ? ownView :
    event.target.id === "player-date" ? playerView : null;
  if (!v) return;
  const date = event.target.value;
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) v.date = date;
  drawPlayer(v);
});

async function rankedPlayers(userId) {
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
    element.innerHTML = empty("Войди, чтобы увидеть рейтинг игроков.");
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
    element.innerHTML = empty("Рейтинг пока пуст.");
    return;
  }

  element.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>№</th>
          <th>Игрок</th>
          <th>Прогнозы</th>
          <th>Точные</th>
          <th>Очки</th>
        </tr>
      </thead>
      <tbody>
        ${players.map((p, index) => `
          <tr>
            <td>${index + 1}</td>
            <td>
              <button class="player-link" data-player="${index}">
                ${esc(p.username)}${p.user_id === userId ? " (ты)" : ""} ›
              </button>
            </td>
            <td>${Number(p.played_predictions)}</td>
            <td>${Number(p.exact_predictions)}</td>
            <td><strong>${Number(p.total_points)}</strong></td>
          </tr>
        `).join("")}
      </tbody>
    </table>
  `;
  element.querySelectorAll("[data-player]").forEach(button => {
    button.onclick = () => {
      const index = Number(button.dataset.player);
      if (state.user?.id !== userId) return;
      const v = {player: players[index], rank: index + 1, viewer: userId};
      playerView = v;
      element.classList.remove("table-wrapper");
      element.innerHTML = '<button data-back-board>← К рейтингу</button>' + empty("Загружаем прогнозы…");
      element.scrollIntoView({block:"nearest"});
      loadPlayer(v, ++boardVersion).catch(() => {
        if (v === playerView) element.innerHTML = '<button data-back-board>← К рейтингу</button>' +
          empty("Не удалось загрузить прогнозы. Открой профиль ещё раз.");
      });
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
    exact_predictions: scored.filter(r => Number(r.points)===10).length
  };
  populateDays(v, rows);
  const players = await rankedPlayers(userId);
  if (!players || ownView !== v || state.tab !== "profile") return;
  const index = players.findIndex(p => p.user_id === userId);
  v.rank = index >= 0 ? index+1 : "—";
  if (index >= 0) v.player = players[index];
  drawPlayer(v);
}

function updateAccountButton() {
  $("account-button").textContent = state.user
    ? state.profile?.username || "Мой профиль"
    : "Войти";
}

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
    await applySession({user});
    $("auth-dialog").close();
    $("username").value = "";
  } catch (error) {
    $("auth-message").textContent = error.message;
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
    state.drafts.clear();
    state.predictions.clear();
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

async function renderCurrentTab() {

  switch (state.tab) {
    case "predictions":
      renderPredictions();
      break;
    case "schedule":
      renderSchedule();
      break;
    case "standings":
      renderStandings();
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
  if (data.predictionFilter) { state.predictionFilter = data.predictionFilter; renderPredictions(); return; }
  if (data.matchDetails !== undefined) { await showMatchDetails(Number(data.matchDetails)); return; }
  if (data.closeMatchDetails !== undefined) { matchDetailsRequest++; $("match-details-dialog").close(); return; }
  if (data.club !== undefined) { showClubDetails(Number(data.club), Number(data.opponent) || null); return; }
  if (data.closeClub !== undefined) { $("club-dialog").close(); return; }
  if (data.id && lockControls(Number(data.id))) return;

  if (data.backBoard !== undefined) {
    showTab("leaderboard");
    return;
  }
  const view = state.tab === "profile" ? ownView : playerView;
  if (data.playerStep && view?.days) {
    const dates = [...view.days.keys()].sort();
    const next = data.playerStep === "1" ? dates.find(d => d > view.date)
      : dates.reverse().find(d => d < view.date);
    if (next) view.date = next;
    drawPlayer(view);
    return;
  }

  if (data.tab) {
    showTab(data.tab);
    window.scrollTo(0, 0);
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
    localStorage.removeItem(nickKey);
    await applySession(null);
  }
});

$("account-button").addEventListener("click", () => {
  state.user ? showTab("profile") : openAuth();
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
    {auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}}
  );

  const nick = localStorage.getItem(nickKey);
  if (nick) state.user = await loginByNick(nick);
  await refresh();
  updateAccountButton();

  setInterval(refresh, CONFIG.REFRESH_INTERVAL_MS);
  setInterval(() => {
    if (!document.hidden && state.matches.some(m => m.status !== "finished" &&
        m.prediction_phase !== "closed" && Date.parse(m.start_at) <= Date.now() &&
        Date.now()-Date.parse(m.start_at)<7200000)) refresh();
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
