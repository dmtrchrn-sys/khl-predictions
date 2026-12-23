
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
  authMode: "login",
  busy: false,
  saving: new Set()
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
  return match.status === "scheduled" &&
    Date.parse(match.start_at) > Date.now();
}

function displayStatus(match) {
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

  const [teams, stats, matches] = await Promise.all([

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
      .order("id"))

  ]);

  state.teams = new Map(
    teams.map(t => [Number(t.id), t])
  );

  state.stats = new Map(
    stats.map(t => [Number(t.team_id), t])
  );

  state.matches = matches;

  updateTeamFilter();
}

async function loadUserData() {

  const userId = state.user?.id;

  if (!userId) {
    state.profile = null;
    state.predictions.clear();
    return;
  }

  const [profileResult, predictions] = await Promise.all([

    state.db.from("profiles")
      .select("*")
      .eq("id", userId)
      .maybeSingle(),

    readAll(() => state.db
      .from("prediction_results")
      .select("*")
      .eq("user_id", userId)
      .eq("season", CONFIG.SEASON)
      .order("match_id"))

  ]);

  if (state.user?.id !== userId) return;

  if (profileResult.error) throw profileResult.error;

  state.profile = profileResult.data;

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

function teamLogo(team, small = false) {
  const id = Number(team?.id);
  const remote = safeLogo(team?.logo);
  const src = clubLogos.has(id) ? `clubs/${id}.png` : remote;
  if (!src) return "";
  const fallback = remote && src !== remote ? ` data-backup="${esc(remote)}"` : "";
  return `<span class="logo-slot ${small ? "small-logo" : "team-logo"}"><img src="${esc(src)}" alt=""${fallback} onerror="if(this.dataset.backup){this.src=this.dataset.backup;delete this.dataset.backup}else{this.parentElement.remove()}"></span>`;
}


function teamCard(teamId, showStats = true) {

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
      method: saved?.finish_type ?? null
    });
  }

  return state.drafts.get(id);
}

function scoreControl(side, value, id, teamId) {
  const name = esc(state.teams.get(Number(teamId))?.name || (side === "home" ? "Хозяева" : "Гости"));

  return `
    <div class="score-controls">
      <button data-score="-1"
              data-side="${side}"
              data-id="${id}"
              aria-label="Уменьшить счёт, ${name}">−</button>
      <span class="score-value" aria-live="polite"
            id="score-${id}-${side}">${value}</span>
      <button data-score="1"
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
  if (unchanged) return ["saved", "✓ Прогноз сохранён", "✓ Сохранено"];
  if (p) return ["edited", "Сохранить изменения", "Есть изменения"];
  return ["new", "Сохранить прогноз", d.home || d.away || d.method ? "Черновик" : "Нет прогноза"];
}

function syncCard(id, clearError = true) {
  const card = $(`match-${id}`);
  if (!card) return;
  const [mode, title, badge] = saveState(id);
  const button = card.querySelector("[data-save]");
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
        <span class="kickoff"><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/></svg>${timeLabel(match.start_at)} МСК</span>
        <span class="pick-state" role="status">${badge}</span>
      </div>

      <div class="match-teams">
        <div>
          ${teamCard(match.home_team_id)}
          ${scoreControl("home", draft.home, id, match.home_team_id)}
        </div>

        <div class="muted">VS</div>

        <div>
          ${teamCard(match.away_team_id)}
          ${scoreControl("away", draft.away, id, match.away_team_id)}
        </div>
      </div>

      <div class="methods" role="group" aria-label="Способ завершения">
        ${Object.entries(METHODS).map(([key, label]) => `
          <button
            aria-pressed="${draft.method === key}" data-method="${key}"
            data-id="${id}"
            class="${draft.method === key ? "active" : ""}">
            ${label}
          </button>
        `).join("")}
      </div>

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

  const matches = availableMatches(selectedDate);
  const closed = selectedDate > today ? [] : state.matches
    .filter(m => !canPredict(m) && dateKey(m.start_at) === selectedDate)
    .map(match => ({...state.predictions.get(Number(match.id)), match}));
  showPredictionCount(matches);
  if (!matches.length && (closed.length || selectedDate < today)) {
    $("prediction-count").textContent = "Матчей: " + closed.length +
      (state.user ? " · Очки за день: " + dayTotal(closed) : "");
  }
  $("prediction-list").innerHTML = matches.map(predictionCard).join("") +
    (matches.length && closed.length ? "<h3>Приём прогнозов закрыт</h3>" : "") +
    closed.map(gameCard).join("") ||
    empty(selectedDate < today ? "На эту дату нет загруженных матчей." : "На эту дату нет доступных прогнозов.");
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
  state.saving.add(id);

  syncCard(id);

  try {

    const row = {
      home_score: draft.home,
      away_score: draft.away,
      finish_type: draft.method
    };

    // Не используем upsert с полями идентификации:
    // права UPDATE в базе ограничены счётом и методом.

    const existing = state.predictions.get(id);

    let result;

    if (existing) {
      result = await state.db
        .from("predictions")
        .update(row)
        .eq("user_id", userId)
        .eq("match_id", id)
        .select()
        .single();
    } else {
      result = await state.db
        .from("predictions")
        .insert({
          ...row,
          user_id: userId,
          match_id: id
        })
        .select()
        .single();
    }

    if (result.error) throw result.error;

    if (state.user?.id !== userId) return;

    state.predictions.set(id, result.data);
    if (state.tab === "predictions") showPredictionCount(availableMatches(state.predictionDate));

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

function scheduleCard(match) {

  const finished = match.status === "finished";
  const score = finished
    ? `${match.home_score} : ${match.away_score}`
    : "— : —";

  return `
    <article class="card">
      <div class="match-header">
        <span>${timeLabel(match.start_at)} МСК</span>
        <span>${esc(displayStatus(match))}</span>
      </div>

      <div class="match-teams">
        ${teamCard(match.home_team_id, false)}
        <div>
          <div class="score">${esc(score)}</div>
          <div class="muted">
            ${finished ? esc(METHODS[match.finish_type]) : ""}
          </div>
        </div>
        ${teamCard(match.away_team_id, false)}
      </div>

      ${canPredict(match) && Date.parse(match.start_at) <= Date.now() + CONFIG.PREDICTION_DAYS * 86400000 ? `
        <button class="save-button"
                data-open-match="${Number(match.id)}">
          Сделать прогноз
        </button>
      ` : ""}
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
                  ${teamLogo(team, true)}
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
      <div>Прогноз<b>${g.home_score != null ? score(g) : "—"}</b></div>
      <div>Результат<b>${m.status === "finished" ? score(m) : ["cancelled","postponed"].includes(m.status) ? "—" : "Ожидается"}</b></div>
      <div>Очки<b class="${g.points == null ? "" : Number(g.points) ? "win-text" : "loss-text"}">${g.points == null ? "—" : Number(g.points)}</b></div>
    </div>
  </article>`;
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
    ${!dates.length ? empty(v.own ? "У тебя пока нет прогнозов." : "Пока нет доступных прогнозов. Они появятся после начала матчей со статусом «В процессе» или «Завершён».") : `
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
}

async function loadPlayer(v, version) {
  const rows = await readAll(() => state.db.from("prediction_results")
    .select("match_id,home_score,away_score,finish_type,points")
    .eq("user_id", v.player.user_id).eq("season", CONFIG.SEASON).order("match_id"));
  if (version !== boardVersion || v !== playerView || state.user?.id !== v.viewer) return;
  populateDays(v, rows);
}

function populateDays(v, rows) {
  const matches = new Map(state.matches.map(m => [Number(m.id), m]));
  const days = new Map();
  for (const row of rows) {
    const match = matches.get(Number(row.match_id));
    if (!match) continue;
    if (!v.own && (!["live","finished"].includes(match.status) ||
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
    .from("leaderboard")
    .select("*")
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
        <p>Войди или зарегистрируйся для участия в игре.</p>
        <button class="primary" data-login>Войти</button>
      </div>
    `;
    return;
  }

  if (!state.profile) {
    element.innerHTML = `
      <div class="card">
        <h3>Создание профиля</h3>
        <form id="profile-form">
          <label>Никнейм</label>
          <input name="username"
                 required minlength="3" maxlength="30"
                 value="${esc(state.user.user_metadata?.username || "")}">
          <button class="primary" type="submit">Сохранить</button>
        </form>
        <button data-logout>Выйти</button>
      </div>
    `;
    return;
  }

  const userId = state.user.id;
  const v = {own:true, date:ownView?.date, rank:ownView?.rank || "—"};
  ownView = v;
  const rows = [...state.predictions.values()];
  const scored = rows.filter(r => r.points != null);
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

async function createProfile(username) {

  if (!state.user) throw new Error("Необходимо войти.");

  const name = username.trim();

  if (name.length < 3 || name.length > 30) {
    throw new Error("Никнейм должен содержать от 3 до 30 символов.");
  }

  const { data, error } = await state.db
    .from("profiles")
    .insert({
      id: state.user.id,
      username: name
    })
    .select()
    .single();

  if (error) throw error;

  state.profile = data;
  await renderProfile();
  updateAccountButton();
}

// Авторизация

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

function switchAuthMode() {

  state.authMode =
    state.authMode === "login" ? "register" : "login";

  const register = state.authMode === "register";

  $("auth-title").textContent =
    register ? "Регистрация" : "Вход в игру";

  $("auth-submit").textContent =
    register ? "Зарегистрироваться" : "Войти";

  $("auth-switch").textContent =
    register ? "Уже есть аккаунт" : "Создать аккаунт";

  $("username-label").hidden = !register;
  $("username").required = register;
  $("auth-message").textContent = "";
}

async function submitAuth(event) {

  event.preventDefault();

  if (!state.db) return;

  const email = $("email").value.trim();
  const password = $("password").value;
  const username = $("username").value.trim();

  $("auth-submit").disabled = true;
  $("auth-message").textContent = "";

  try {

    let result;

    if (state.authMode === "register") {

      result = await state.db.auth.signUp({
        email,
        password,
        options: {
          data: { username },
          emailRedirectTo: location.origin + location.pathname
        }
      });

    } else {

      result = await state.db.auth.signInWithPassword({
        email,
        password
      });

    }

    if (result.error) throw result.error;

    $("password").value = "";

    if (!result.data.session) {
      $("auth-message").textContent =
        "Проверь почту и подтверди регистрацию.";
      return;
    }

    $("auth-dialog").close();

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
    state.profile = null;
  }

  updateAccountButton();

  await loadUserData();

  updateAccountButton();

  if (state.user && !state.profile && previousId !== state.user.id) {
    showTab("profile");
  } else {
    await renderCurrentTab();
  }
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
    const { error } = await state.db.auth.signOut();
    if (error) notice(error.message, true);
  }

});

document.addEventListener("submit", async event => {

  if (event.target.id !== "profile-form") return;

  event.preventDefault();

  const username = new FormData(event.target).get("username");
  const button = event.target.querySelector("button[type=submit]");

  button.disabled = true;

  try {
    await createProfile(String(username));
    notice("Профиль создан.");
  } catch (error) {
    notice("Ошибка создания профиля: " + error.message, true);
  } finally {
    button.disabled = false;
  }
});

$("account-button").addEventListener("click", () => {
  state.user ? showTab("profile") : openAuth();
});

$("auth-form").addEventListener("submit", submitAuth);
$("auth-switch").addEventListener("click", switchAuthMode);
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
    CONFIG.SUPABASE_PUBLISHABLE_KEY
  );

  const { data, error } = await state.db.auth.getSession();

  if (error) {
    notice(error.message, true);
    return;
  }

  state.user = data.session?.user || null;

  await refresh();

  updateAccountButton();

  state.db.auth.onAuthStateChange((event, session) => {

    // Запросы к базе выполняются вне callback авторизации.

    setTimeout(() => {
      applySession(session).catch(error =>
        notice(error.message, true)
      );
    }, 0);

  });

  setInterval(refresh, CONFIG.REFRESH_INTERVAL_MS);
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
