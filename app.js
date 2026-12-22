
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
  conference: "west", predictionDate: null,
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

  state.profile = null;
  state.predictions.clear();

  if (!userId) return;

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

      return `<span class="dot ${win ? "win" : "loss"}"
        title="${esc(label)}"
        aria-label="${esc(label)}"></span>`;
    }).join("")
  }</div>`;
}

function teamLogo(team, small = false) {
  const logo = safeLogo(team?.logo);
  const initials = esc(String(team?.name || "?").trim().slice(0, 2).toUpperCase());
  return `<span class="logo-slot ${small ? "small-logo" : "team-logo"}"><span class="logo-fallback">${initials}</span>${logo ? `<img src="${esc(logo)}" alt="" style="display:none" onload="this.style.display='block';this.previousElementSibling.style.display='none'" onerror="this.remove()">` : ""}</span>`;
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
        <div class="team-stat">
          ${stats.wins} В / ${stats.losses} П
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

function scoreControl(side, value, id) {

  return `
    <div class="score-controls">
      <button data-score="-1"
              data-side="${side}"
              data-id="${id}"
              aria-label="Уменьшить счёт">−</button>
      <span class="score-value"
            id="score-${id}-${side}">${value}</span>
      <button data-score="1"
              data-side="${side}"
              data-id="${id}"
              aria-label="Увеличить счёт">+</button>
    </div>
  `;
}

function predictionCard(match) {

  const id = Number(match.id);
  const draft = getDraft(id);
  const saved = state.predictions.get(id);

  return `
    <article class="card" id="match-${id}">
      <div class="match-header">
        <span>${esc(dateLabel(match.start_at))}</span>
        <span>${timeLabel(match.start_at)} МСК</span>
      </div>

      <div class="match-teams">
        <div>
          ${teamCard(match.home_team_id)}
          ${scoreControl("home", draft.home, id)}
        </div>

        <div class="muted">VS</div>

        <div>
          ${teamCard(match.away_team_id)}
          ${scoreControl("away", draft.away, id)}
        </div>
      </div>

      <div class="methods">
        ${Object.entries(METHODS).map(([key, label]) => `
          <button
            data-method="${key}"
            data-id="${id}"
            class="${draft.method === key ? "active" : ""}">
            ${label}
          </button>
        `).join("")}
      </div>

      <button class="primary save-button"
              data-save="${id}"
              ${state.saving.has(id) ? "disabled" : ""}>
        ${saved ? "Обновить прогноз" : "Сохранить прогноз"}
      </button>

      <div id="message-${id}" class="match-message">
        ${saved ? `
          <span class="saved">
            Сохранён: ${saved.home_score}:${saved.away_score}
            · ${esc(METHODS[saved.finish_type])}
          </span>
        ` : ""}
      </div>
    </article>
  `;
}

function renderPredictions() {

  const today = dateKey();

  if (!state.predictionDate ||
      state.predictionDate < today) {
    state.predictionDate = today;
  }

  const selectedDate = state.predictionDate;

  const tomorrow = new Date(today + "T12:00:00Z");
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);

  const tomorrowKey =
    tomorrow.toISOString().slice(0, 10);

  const maxDate = new Date(today + "T12:00:00Z");
  maxDate.setUTCDate(
    maxDate.getUTCDate() + CONFIG.PREDICTION_DAYS
  );

  const maxDateKey =
    maxDate.toISOString().slice(0, 10);

  $("prediction-date-label").textContent =
    dateLabel(selectedDate + "T12:00:00Z");

  $("prediction-day-label").textContent =
    selectedDate === today
      ? "Сегодня"
      : selectedDate === tomorrowKey
        ? "Завтра"
        : "";

  $("prediction-prev").disabled =
    selectedDate <= today;

  $("prediction-next").disabled =
    selectedDate >= maxDateKey;

  $("prediction-today").hidden =
    selectedDate === today;

  const limit = Date.now() +
    CONFIG.PREDICTION_DAYS * 86400000;

  const matches = state.matches.filter(m =>
    canPredict(m) &&
    dateKey(m.start_at) === selectedDate &&
    Date.parse(m.start_at) <= limit
  );

  $("prediction-count").textContent =
    "Доступно матчей: " + matches.length;

  $("prediction-list").innerHTML = matches.length
    ? matches.map(predictionCard).join("")
    : empty("На эту дату нет доступных прогнозов.");
}

  const limit = Date.now() +
    CONFIG.PREDICTION_DAYS * 86400000;

  const matches = state.matches.filter(m =>
    canPredict(m) &&
    Date.parse(m.start_at) <= limit
  );

  $("prediction-list").innerHTML = matches.length
    ? matches.map(predictionCard).join("")
    : empty("Нет доступных матчей для прогнозирования.");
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

  const button = document.querySelector(`[data-save="${id}"]`);
  if (button) button.disabled = true;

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

    if (button) button.textContent = "Обновить прогноз";

    matchMessage(
      id,
      `Прогноз сохранён: ${draft.home}:${draft.away} · ` +
      METHODS[draft.method]
    );

  } catch (error) {
    matchMessage(id, "Не удалось сохранить: " + error.message, true);
  } finally {
    state.saving.delete(id);
    if (button) button.disabled = false;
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

async function renderLeaderboard() {

  const element = $("leaderboard-table");

  if (!state.user) {
    element.innerHTML = empty("Войди, чтобы увидеть рейтинг игроков.");
    return;
  }

  const userId = state.user.id;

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
              ${esc(p.username)}
              ${p.user_id === userId ? " (ты)" : ""}
            </td>
            <td>${Number(p.played_predictions)}</td>
            <td>${Number(p.exact_predictions)}</td>
            <td><strong>${Number(p.total_points)}</strong></td>
          </tr>
        `).join("")}
      </tbody>
    </table>
  `;
}

// Личный профиль

function renderProfile() {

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

  const predictions = [...state.predictions.values()];

  const completed = predictions.filter(p =>
    p.points !== null && p.points !== undefined
  );

  const points = completed.reduce(
    (sum, p) => sum + Number(p.points), 0
  );

  const exact = completed.filter(p => Number(p.points) === 10).length;

  const history = predictions
    .map(p => ({
      ...p,
      match: state.matches.find(
        m => Number(m.id) === Number(p.match_id)
      )
    }))
    .sort((a, b) =>
      Date.parse(b.match?.start_at || 0) -
      Date.parse(a.match?.start_at || 0)
    );

  element.innerHTML = `
    <div class="card">
      <h3>${esc(state.profile.username)}</h3>

      <div class="stats-grid">
        <div class="stat-box">
          <strong>${points}</strong>
          <span class="muted">Очки</span>
        </div>
        <div class="stat-box">
          <strong>${completed.length}</strong>
          <span class="muted">Рассчитано</span>
        </div>
        <div class="stat-box">
          <strong>${exact}</strong>
          <span class="muted">Точные</span>
        </div>
      </div>

      <button data-logout>Выйти из аккаунта</button>
    </div>

    <h3>История прогнозов</h3>

    ${history.length ? history.map(p => {

      const m = p.match;

      const home = state.teams.get(
        Number(m?.home_team_id)
      )?.name;

      const away = state.teams.get(
        Number(m?.away_team_id)
      )?.name;

      return `
        <div class="card">
          <div class="muted">
            ${m ? esc(dateLabel(m.start_at)) : ""}
          </div>
          <h3>${esc(home || "Матч")} — ${esc(away || "")}</h3>
          <p>
            Твой прогноз: ${p.home_score}:${p.away_score}
            · ${esc(METHODS[p.finish_type])}
          </p>
          <p>
            Результат:
            ${m?.status === "finished"
              ? `${m.home_score}:${m.away_score} · ` +
                esc(METHODS[m.finish_type])
              : "Ожидается"}
          </p>
          <strong>
            ${p.points == null
              ? "Ожидает расчёта"
              : Number(p.points) + " очков"}
          </strong>
        </div>
      `;
    }).join("") : empty("У тебя пока нет прогнозов.")}
  `;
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
  renderProfile();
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
    state.drafts.clear();
    state.predictions.clear();
    state.profile = null;
  }

  updateAccountButton();

  await loadUserData();

  updateAccountButton();

  if (state.user && !state.profile) {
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
      renderProfile();
      break;
  }
}

function showTab(tab) {

  if (!document.getElementById(tab)?.classList.contains("page")) {
    return;
  }

  state.tab = tab;

  document.querySelectorAll(".page").forEach(page => {
    page.hidden = page.id !== tab;
  });

  document.querySelectorAll("[data-tab]").forEach(button => {
    button.classList.toggle("active", button.dataset.tab === tab);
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

  if (data.tab) {
    showTab(data.tab);
  }

  if (data.conference) {

    state.conference = data.conference;

    document.querySelectorAll("[data-conference]")
      .forEach(b => b.classList.toggle(
        "active",
        b.dataset.conference === state.conference
      ));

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
  }

  if (data.method && METHODS[data.method]) {

    const id = Number(data.id);

    getDraft(id).method = data.method;

    document.querySelectorAll(
      `[data-method][data-id="${id}"]`
    ).forEach(b => b.classList.toggle(
      "active",
      b.dataset.method === data.method
    ));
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
    showTab("predictions");

    requestAnimationFrame(() => {
      $(`match-${Number(data.openMatch)}`)
        ?.scrollIntoView({ behavior: "smooth", block: "center" });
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
}

init().catch(error =>
  notice("Ошибка запуска: " + error.message, true)
);
function shiftPredictionDate(days) {

  const today = dateKey();

  const current = state.predictionDate || today;

  const date = new Date(current + "T12:00:00Z");

  date.setUTCDate(date.getUTCDate() + days);

  const nextDate = date.toISOString().slice(0, 10);

  const maxDate = new Date(today + "T12:00:00Z");

  maxDate.setUTCDate(
    maxDate.getUTCDate() + CONFIG.PREDICTION_DAYS
  );

  const maxDateKey =
    maxDate.toISOString().slice(0, 10);

  if (nextDate < today || nextDate > maxDateKey) {
    return;
  }

  state.predictionDate = nextDate;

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
