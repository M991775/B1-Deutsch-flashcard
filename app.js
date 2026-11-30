// Deutsch1000 — Anki 式每日学习 + 自由浏览（本地保存，无需账号）

/* ============ 常量与配置 ============ */
const PROGRESS_KEY = "deutsch1000-progress-v1";   // 兼容旧版本 key
const DAILY_KEY = "deutsch1000-daily-v1";         // { "YYYY-MM-DD": 当日已学新词数 }
const MODE_KEY = "deutsch1000-mode-v1";           // "daily" | "browse"
const APPEARANCE_KEY = "deutsch1000-appearance-chances-v1";
const MISS_KEY = "deutsch1000-miss-counts-v1";
const HISTORY_KEY = "deutsch1000-recent-v1";
const GRAMMAR_KEY = "deutsch1000-grammar-progress-v1";

const EASE_DEFAULT = 2.5;     // 起始难度系数
const EASE_MIN = 1.3;         // 难度系数下限
const MATURE_INTERVAL = 21;   // 间隔 >= 21 天视为「已掌握」
const NEW_PER_DAY = 10;       // 每天新词上限
const NEW_WORD_START_ID = 116; // 新增 B1 词的起始 id（每日新词优先学这些）
const BASE_APPEARANCE_CHANCE = 10; // 自由浏览随机权重基准
const MAX_RECENT = 10;

const $ = id => document.getElementById(id);

/* ============ 工具函数 ============ */
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + days);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

function escapeHTML(value) {
  return String(value ?? "—").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function readJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key) || JSON.stringify(fallback)); }
  catch { return fallback; }
}

function saveJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { console.warn("save failed", key, e); }
}

/* ============ 状态 ============ */
let words = [];
let progress = readJSON(PROGRESS_KEY, {});
let daily = readJSON(DAILY_KEY, {});
let mode = readJSON(MODE_KEY, "daily");
let appearanceChances = readJSON(APPEARANCE_KEY, {});
let missCounts = readJSON(MISS_KEY, {});
let recentWordIds = readJSON(HISTORY_KEY, []);

// 每日会话
let session = [];        // 本次会话的单词数组（到期复习 + 新词）
let sessionIndex = 0;
let revealed = false;

// 自由浏览
let filtered = [];
let currentIndex = 0;

// 语法
let grammarTopics = [];
let grammarProgress = readJSON(GRAMMAR_KEY, {});
let selectedGrammarId = null;

/* ============ 数据迁移（旧 progress → 新 schema） ============ */
function migrateProgress() {
  let changed = false;
  for (const id of Object.keys(progress)) {
    const p = progress[id];
    if (!p || typeof p !== "object") { progress[id] = null; changed = true; continue; }
    if (typeof p.reps === "number" && typeof p.ease === "number") {
      // 已是新 schema，仅规范化 dueAt 为本地日期串
      if (p.dueAt && p.dueAt.length > 10) { p.dueAt = p.dueAt.slice(0, 10); changed = true; }
      continue;
    }
    // 旧 schema：{ seen, status:"review"|"known", intervalDays, dueAt(ISO), lastRatedAt }
    const wasKnown = p.status === "known";
    const interval = Number(p.intervalDays) || (wasKnown ? 4 : 1);
    progress[id] = {
      seen: true,
      reps: wasKnown ? 2 : 0,
      ease: EASE_DEFAULT,
      intervalDays: interval,
      dueAt: (p.dueAt && p.dueAt.slice(0, 10) > todayStr()) ? p.dueAt.slice(0, 10) : todayStr(),
      lastRatedAt: p.lastRatedAt || new Date().toISOString()
    };
    changed = true;
  }
  if (changed) saveJSON(PROGRESS_KEY, progress);
}

/* ============ 调度 ============ */
function isDue(word) {
  const p = progress[word.id];
  if (!p || !p.seen) return false;
  return (p.dueAt || "0").slice(0, 10) <= todayStr();
}

function isMature(word) {
  const p = progress[word.id];
  return !!(p && p.seen && (p.intervalDays || 0) >= MATURE_INTERVAL);
}

// 状态：new（未学）| review（今天到期）| known（已掌握）| learning（已学、未到期）
function statusOf(word) {
  const p = progress[word.id];
  if (!p || !p.seen) return "new";
  if (isDue(word)) return "review";
  if (isMature(word)) return "known";
  return "learning";
}

function getIntervalInfo(word) {
  const p = progress[word.id] || {};
  return {
    reps: Number(p.reps) || 0,
    ease: Number(p.ease) || EASE_DEFAULT,
    intervalDays: Number(p.intervalDays) || 0
  };
}

// 评级：again / good / easy（简化 SM-2）
function applyRating(rating) {
  const word = getCurrentWord();
  if (!word) return;

  const wasNew = !progress[word.id]?.seen;
  const info = getIntervalInfo(word);
  let reps, ease, interval;

  if (rating === "again") {
    reps = 0;
    ease = Math.max(EASE_MIN, info.ease - 0.2);
    interval = 1;
  } else if (rating === "good") {
    reps = info.reps + 1;
    ease = info.ease;
    interval = reps === 1 ? 1 : Math.max(1, Math.round(info.intervalDays * ease));
  } else { // easy
    reps = info.reps + 1;
    ease = info.ease;
    interval = reps === 1 ? 3 : Math.max(2, Math.round(info.intervalDays * ease * 1.3));
  }

  progress[word.id] = {
    seen: true,
    reps,
    ease,
    intervalDays: interval,
    dueAt: addDays(todayStr(), interval),
    lastRatedAt: new Date().toISOString()
  };

  // 新词首次评级时计入「当日新词数」（上限 NEW_PER_DAY）
  if (wasNew) {
    daily[todayStr()] = Math.min(NEW_PER_DAY, (daily[todayStr()] || 0) + 1);
    saveJSON(DAILY_KEY, daily);
  }

  saveJSON(PROGRESS_KEY, progress);
  updateStats();

  const msg = rating === "again"
    ? "已加入复习：明天再出现。"
    : `已安排：${interval} 天后复习。`;
  $("feedback").textContent = msg;

  if (mode === "daily") {
    advance();
  } else if (filtered.length) {
    showRandomWord();
  }
}

/* ============ 每日会话 ============ */
function buildSession() {
  const today = todayStr();
  const newCountToday = daily[today] || 0;

  // 到期复习（不限量，优先）
  const due = words.filter(isDue);

  // 新词：新增 B1 词（id ≥ NEW_WORD_START_ID）优先，其次原有词；各自按 id 升序
  const unseen = words.filter(w => !progress[w.id]?.seen)
    .sort((a, b) => {
      const pa = Number(a.id) >= NEW_WORD_START_ID ? 0 : 1;
      const pb = Number(b.id) >= NEW_WORD_START_ID ? 0 : 1;
      if (pa !== pb) return pa - pb;
      return Number(a.id) - Number(b.id);
    });
  const slots = Math.max(0, NEW_PER_DAY - newCountToday);
  const fresh = unseen.slice(0, slots);

  return { due, fresh, newCountToday, slots };
}

function updateDailyPanel() {
  const today = todayStr();
  $("daily-new-count").textContent = `${daily[today] || 0} / ${NEW_PER_DAY}`;
  $("daily-due-count").textContent = words.filter(isDue).length;
  $("daily-session-pos").textContent = session.length
    ? `${Math.min(sessionIndex + 1, session.length)} / ${session.length}`
    : "0 / 0";
}

function startDailySession() {
  const s = buildSession();
  session = [...s.due, ...s.fresh];
  sessionIndex = 0;
  revealed = false;

  updateDailyPanel();

  if (!session.length) {
    $("daily-hint").textContent = "今日任务已全部完成，明天再来学新词 🎉";
    renderEmpty();
    return;
  }
  $("daily-hint").textContent = "先做到期复习，再学新词";
  renderCurrent();
}

function advance() {
  if (!session.length) { renderEmpty(); return; }
  if (sessionIndex < session.length - 1) {
    sessionIndex++;
    revealed = false;
    renderCurrent();
  } else {
    // 会话结束
    session = [];
    sessionIndex = 0;
    revealed = false;
    $("daily-hint").textContent = "今日任务已全部完成，明天再来学新词 🎉";
    renderEmpty();
  }
  updateDailyPanel();
}

function getCurrentWord() {
  if (mode === "daily") {
    return session[sessionIndex] || null;
  }
  return filtered[currentIndex] || null;
}

/* ============ 自由浏览（保留原有随机加权） ============ */
function getDeckNumber(word) {
  return Math.ceil(Number(word.id) / 100);
}

function populateDeckFilter() {
  const deckFilter = $("deck-filter");
  const currentValue = deckFilter.value || "all";
  const deckNumbers = [...new Set(words.map(getDeckNumber))]
    .filter(n => n > 0).sort((a, b) => a - b);
  deckFilter.innerHTML = `<option value="all">All decks</option>` +
    deckNumbers.map(n => `<option value="${n}">Deck ${n}</option>`).join("");
  if (currentValue === "all" || deckNumbers.includes(Number(currentValue))) {
    deckFilter.value = currentValue;
  }
}

function getAppearanceChance(word) {
  return Number(appearanceChances[word.id]) || BASE_APPEARANCE_CHANCE;
}

function getWeightIncrease(word) {
  const misses = Number(missCounts[word.id]) || 0;
  if (misses < 20) return 1;
  if (misses < 40) return 1.3;
  if (misses < 60) return 1.5;
  if (misses < 80) return 2;
  return 2.5;
}

function selectRandomWord() {
  if (!filtered.length) return -1;
  let candidates = filtered.filter(w => !(statusOf(w) === "review" && recentWordIds.includes(w.id)));
  if (!candidates.length) candidates = [...filtered];

  const weighted = candidates.map(word => ({
    word,
    weight: getAppearanceChance(word) * (isMature(word) ? 0.2 : 1)
  }));
  const totalWeight = weighted.reduce((s, it) => s + it.weight, 0);
  let random = Math.random() * totalWeight;
  let selected = weighted[weighted.length - 1].word;
  for (const it of weighted) {
    random -= it.weight;
    if (random < 0) { selected = it.word; break; }
  }

  filtered.forEach(word => {
    if (word.id === selected.id) {
      appearanceChances[word.id] = BASE_APPEARANCE_CHANCE;
      missCounts[word.id] = 0;
    } else {
      appearanceChances[word.id] = getAppearanceChance(word) + getWeightIncrease(word);
      missCounts[word.id] = (Number(missCounts[word.id]) || 0) + 1;
    }
  });
  saveJSON(APPEARANCE_KEY, appearanceChances);
  saveJSON(MISS_KEY, missCounts);
  return filtered.indexOf(selected);
}

function showRandomWord() {
  currentIndex = selectRandomWord();
  revealed = false;
  if (currentIndex >= 0) {
    recordWord(filtered[currentIndex]);
  }
  renderCurrent();
}

function recordWord(word) {
  if (!word) return;
  recentWordIds = recentWordIds.filter(id => id !== word.id);
  recentWordIds.push(word.id);
  if (recentWordIds.length > MAX_RECENT) recentWordIds = recentWordIds.slice(-MAX_RECENT);
  saveJSON(HISTORY_KEY, recentWordIds);
}

function applyFilters() {
  const type = $("type-filter").value;
  const status = $("status-filter").value;
  const deck = $("deck-filter").value;
  const level = $("level-filter").value;
  const query = $("search").value.trim().toLowerCase();

  filtered = words.filter(word =>
    (type === "all" || word.type === type) &&
    (status === "all" ||
      (status === "studied" && Boolean(progress[word.id]?.seen)) ||
      (status === "new" && !progress[word.id]?.seen) ||
      (status === "review" && isDue(word)) ||
      (status === "known" && isMature(word))) &&
    (deck === "all" || getDeckNumber(word) === Number(deck)) &&
    (level === "all" || String(word.level || "").toUpperCase() === level) &&
    (!query || [word.de, word.en, word.zh, word.topic, word.level, word.example].join(" ").toLowerCase().includes(query))
  );

  const selectedType = $("type-filter").selectedOptions[0].textContent;
  const selectedDeck = deck === "all" ? "" : `Deck ${deck}`;
  const headingParts = [selectedDeck, level === "all" ? "" : level, type === "all" ? "" : selectedType].filter(Boolean);
  $("deck-title").textContent = headingParts.length ? headingParts.join(" · ") : "All vocabulary";

  showRandomWord();
}

/* ============ 渲染 ============ */
const typeLabels = {
  noun: "NOUN", verb: "VERB", adjective: "ADJECTIVE", adverb: "ADVERB",
  preposition: "PREPOSITION", conjunction: "CONJUNCTION", expression: "EXPRESSION",
  "verb-preposition": "VERB + PREPOSITION", "sentence-pattern": "SENTENCE PATTERN", connector: "CONNECTOR"
};

function detail(label, value) {
  return `<div class="detail"><label>${escapeHTML(label)}</label><p>${escapeHTML(value || "—")}</p></div>`;
}

function renderEmpty() {
  $("card-position").textContent = "0 / 0";
  $("word-type").textContent = "DONE";
  $("card-front").innerHTML = '<div class="word-main">今日任务完成 🎉</div><div class="word-sub">明天再来学新词，或切换到「自由浏览」。</div>';
  $("card-back").classList.add("hidden");
  $("feedback").textContent = "";
  $("flip-btn").textContent = "Reveal answer";
}

function renderCurrent() {
  $("total-count").textContent = words.length;

  const word = getCurrentWord();
  if (!word) { renderEmpty(); return; }

  const reverse = $("direction").value === "en-de";
  $("card-position").textContent = mode === "daily"
    ? `${sessionIndex + 1} / ${session.length}`
    : `${currentIndex + 1} / ${filtered.length}`;
  $("word-type").textContent = typeLabels[word.type] || String(word.type || "WORD").toUpperCase();

  $("card-front").innerHTML = reverse
    ? `<div class="word-main">${escapeHTML(word.en)}</div><div class="word-sub">${escapeHTML(word.zh)}</div>`
    : `<div class="word-main">${escapeHTML(word.de)}</div><div class="word-sub">${word.type === "noun" ? escapeHTML(word.plural || "Singular") : escapeHTML(word.level || "German vocabulary")}</div>`;

  $("front-hint").textContent = reverse ? "English + Chinese meaning" : "German vocabulary";

  const grammarDetails = word.type === "noun"
    ? detail("Plural", word.plural)
    : word.type === "verb"
      ? `${detail("Präteritum", word.praet)}${detail("Perfekt", word.perf)}${detail("Preposition", word.prep)}`
      : word.type === "adjective"
        ? `${detail("Komparativ", word.komp)}${detail("Superlativ", word.super)}${detail("Preposition", word.prep)}`
        : `${detail("Category", typeLabels[word.type] || word.type)}${detail("Level", word.level)}${detail("Topic", word.topic)}${detail("Usage / pattern", word.prep || word.usage)}`;

  $("card-back").innerHTML = `
    <p class="eyebrow">ANSWER & DETAILS</p>
    <h3>${escapeHTML(word.de)}</h3>
    <div class="detail-grid">
      ${detail("English", word.en)}
      ${detail("中文", word.zh)}
      ${grammarDetails}
      ${detail("Synonym", word.synonyms)}
      ${detail("Antonym", word.antonyms)}
      ${detail("Level", word.level)}
      ${detail("Topic", word.topic)}
    </div>
    <div class="example">
      <label class="eyebrow">EXAMPLE</label>
      <p><strong>${escapeHTML(word.example)}</strong></p>
      <p class="translation">${escapeHTML(word.exampleEn)}</p>
      <p class="translation">${escapeHTML(word.exampleZh)}</p>
    </div>`;

  $("card-back").classList.toggle("hidden", !revealed);
  $("flip-btn").textContent = revealed ? "Hide answer" : "Reveal answer";

  const st = statusOf(word);
  $("feedback").textContent = st === "known"
    ? "这张卡已标记为「已掌握」。"
    : st === "review" ? "这张卡今天到期，需要复习。"
    : st === "learning" ? "已学习，尚未到期。"
    : "新词。";
}

function updateStats() {
  const studied = words.filter(w => progress[w.id]?.seen).length;
  const known = words.filter(isMature).length;
  const review = words.filter(isDue).length;
  $("studied-count").textContent = studied;
  $("known-count").textContent = known;
  $("review-count").textContent = review;
  const percent = words.length ? Math.round(known / words.length * 100) : 0;
  $("progress-percent").textContent = percent + "%";
  $("progress-bar").style.width = percent + "%";
}

/* ============ 交互 ============ */
function flip() {
  if (!getCurrentWord()) return;
  revealed = !revealed;
  $("card-back").classList.toggle("hidden", !revealed);
  $("flip-btn").textContent = revealed ? "Hide answer" : "Reveal answer";
}

function move(delta) {
  if (mode === "daily") {
    if (!session.length) return;
    if (delta > 0) {
      if (sessionIndex < session.length - 1) { sessionIndex++; revealed = false; renderCurrent(); }
    } else {
      if (sessionIndex > 0) { sessionIndex--; revealed = false; renderCurrent(); }
    }
    updateDailyPanel();
    return;
  }
  // 自由浏览：随机
  if (!filtered.length) return;
  showRandomWord();
}

function setMode(nextMode) {
  mode = nextMode;
  saveJSON(MODE_KEY, mode);
  $("mode-daily").classList.toggle("active", mode === "daily");
  $("mode-browse").classList.toggle("active", mode === "browse");
  $("mode-daily").setAttribute("aria-selected", mode === "daily");
  $("mode-browse").setAttribute("aria-selected", mode === "browse");
  $("daily-panel").style.display = mode === "daily" ? "" : "none";
  $("sidebar").style.display = mode === "browse" ? "" : "none";
  document.querySelector(".workspace").classList.toggle("no-sidebar", mode === "daily");
  $("deck-eyebrow").textContent = mode === "daily" ? "DAILY SESSION" : "FLASHCARD SESSION";
  if (mode === "daily") {
    $("deck-title").textContent = "今日学习";
    startDailySession();
  } else {
    revealed = false;
    applyFilters();
  }
}

/* ============ 语法模块 ============ */
function grammarScore(t) {
  const p = grammarProgress[t.id];
  if (!p || !p.answered) return { correct: 0, total: t.quiz ? t.quiz.length : 0 };
  let correct = 0;
  (t.quiz || []).forEach((q, i) => { if (p.answered[i] === q.answer) correct++; });
  return { correct, total: t.quiz.length };
}

function renderGrammarList() {
  const levels = ["A1", "A2", "B1"];
  const html = levels.map(level => {
    const items = grammarTopics.filter(t => t.level === level);
    const head = level === "B1" ? "B1 · 详解 + 练习" : `${level} · 要点速查`;
    const itemsHtml = items.map(t => {
      const s = grammarScore(t);
      const score = t.quiz && t.quiz.length ? ` <span class="g-score">${s.correct}/${s.total}</span>` : "";
      const active = t.id === selectedGrammarId ? " active" : "";
      return `<button class="g-item${active}" data-id="${escapeHTML(t.id)}">${escapeHTML(t.title)}${score}</button>`;
    }).join("");
    return `<div class="g-group"><div class="g-group-head">${head}</div>${itemsHtml}</div>`;
  }).join("");
  $("grammar-sidebar").innerHTML = html;
  $("grammar-sidebar").querySelectorAll(".g-item").forEach(btn => {
    btn.onclick = () => selectGrammar(btn.dataset.id);
  });
}

function selectGrammar(id) {
  selectedGrammarId = id;
  renderGrammarList();
  renderGrammarDetail();
}

function renderQuizItem(t, qi) {
  const q = t.quiz[qi];
  const p = grammarProgress[t.id] || {};
  const chosen = p.answered ? p.answered[qi] : undefined;
  const answered = chosen !== undefined;
  const optionsHtml = q.options.map((opt, oi) => {
    let cls = "g-opt";
    if (answered) {
      if (oi === q.answer) cls += " correct";
      else if (oi === chosen) cls += " wrong";
    }
    return `<button class="${cls}" data-qi="${qi}" data-oi="${oi}" ${answered ? "disabled" : ""}>${String.fromCharCode(65 + oi)}. ${escapeHTML(opt)}</button>`;
  }).join("");
  const feedback = answered
    ? `<div class="g-feedback ${chosen === q.answer ? "ok" : "no"}">${chosen === q.answer ? "✓ 正确" : "✗ 错误"} — ${escapeHTML(q.explain)}</div>`
    : "";
  return `<div class="g-quiz-item"><p class="g-q">${qi + 1}. ${escapeHTML(q.q)}</p><div class="g-opts">${optionsHtml}</div>${feedback}</div>`;
}

function renderGrammarDetail() {
  const box = $("grammar-detail");
  const t = grammarTopics.find(x => x.id === selectedGrammarId);
  if (!t) { box.innerHTML = '<div class="g-empty">请从左侧选择一个语法专题。</div>'; return; }

  const s = grammarScore(t);
  const examplesHtml = (t.examples && t.examples.length) ? `
    <div class="g-examples">
      <h4>例句</h4>
      ${t.examples.map(e => `<div class="g-ex"><p><strong>${escapeHTML(e.de)}</strong></p><p class="g-ex-zh">${escapeHTML(e.zh)}</p></div>`).join("")}
    </div>` : "";

  const quizHtml = (t.quiz && t.quiz.length) ? `
    <div class="g-quiz">
      <div class="g-quiz-head">
        <h4>练习</h4>
        <span class="g-score-lg">得分 ${s.correct} / ${s.total}</span>
        <button id="g-reset" class="button button-quiet">重新练习</button>
      </div>
      <div class="g-quiz-list">${t.quiz.map((q, i) => renderQuizItem(t, i)).join("")}</div>
    </div>` : "";

  box.innerHTML = `
    <div class="g-detail-head">
      <span class="g-level-badge">${escapeHTML(t.level)}</span>
      <h2>${escapeHTML(t.title)}</h2>
    </div>
    <div class="g-explanation">${t.explanation}</div>
    ${examplesHtml}
    ${quizHtml}`;

  if (t.quiz && t.quiz.length) {
    $("g-reset").onclick = () => resetGrammar(t.id);
    box.querySelectorAll(".g-opt").forEach(btn => {
      btn.onclick = () => answerGrammar(t.id, Number(btn.dataset.qi), Number(btn.dataset.oi));
    });
  }
}

function answerGrammar(topicId, qi, oi) {
  const p = grammarProgress[topicId] || {};
  if (!p.answered) p.answered = {};
  p.answered[qi] = oi;
  grammarProgress[topicId] = p;
  saveJSON(GRAMMAR_KEY, grammarProgress);
  renderGrammarDetail();
  renderGrammarList();
}

function resetGrammar(topicId) {
  delete grammarProgress[topicId];
  saveJSON(GRAMMAR_KEY, grammarProgress);
  renderGrammarDetail();
  renderGrammarList();
}

function setSection(section) {
  const isGrammar = section === "grammar";
  $("flash-section").style.display = isGrammar ? "none" : "";
  $("grammar-section").style.display = isGrammar ? "" : "none";
  $("mode-switch").style.display = isGrammar ? "none" : "";
  $("nav-flash").classList.toggle("active", !isGrammar);
  $("nav-grammar").classList.toggle("active", isGrammar);
}

/* ============ 事件绑定 ============ */
$("flashcard").addEventListener("click", flip);
$("flashcard").addEventListener("keydown", event => {
  if (event.key === "Enter" || event.key === " ") { event.preventDefault(); flip(); }
});
$("flip-btn").onclick = flip;
$("previous-btn").onclick = () => move(-1);
$("next-btn").onclick = () => move(1);
$("again-btn").onclick = () => applyRating("again");
$("good-btn").onclick = () => applyRating("good");
$("easy-btn").onclick = () => applyRating("easy");
$("mode-daily").onclick = () => setMode("daily");
$("mode-browse").onclick = () => setMode("browse");
$("daily-start").onclick = startDailySession;
$("nav-flash").onclick = () => setSection("flash");
$("nav-grammar").onclick = () => setSection("grammar");

["direction", "type-filter", "status-filter", "deck-filter", "level-filter"].forEach(id =>
  $(id).addEventListener("change", () => { if (mode === "browse") applyFilters(); })
);
$("search").addEventListener("input", () => { if (mode === "browse") applyFilters(); });

/* ============ 加载 ============ */
async function loadVocabulary() {
  try {
    const response = await fetch("./vocabulary.json");
    if (!response.ok) throw new Error(`Could not load vocabulary.json (HTTP ${response.status})`);
    const data = await response.json();
    if (!Array.isArray(data)) throw new Error("vocabulary.json must contain a JSON array.");

    words = data;
    migrateProgress();
    populateDeckFilter();

    // 初始化自由浏览权重
    words.forEach(word => {
      if (!Number.isFinite(Number(appearanceChances[word.id])) || Number(appearanceChances[word.id]) <= 0) {
        appearanceChances[word.id] = BASE_APPEARANCE_CHANCE;
      }
      if (!Number.isFinite(Number(missCounts[word.id])) || Number(missCounts[word.id]) < 0) {
        missCounts[word.id] = 0;
      }
    });
    saveJSON(APPEARANCE_KEY, appearanceChances);
    saveJSON(MISS_KEY, missCounts);

    updateStats();
    setMode(mode === "browse" ? "browse" : "daily");
  } catch (error) {
    console.error("Deutsch1000 vocabulary loading error:", error);
    $("total-count").textContent = "0";
    $("card-position").textContent = "0 / 0";
    $("word-type").textContent = "LOAD ERROR";
    $("card-front").innerHTML = '<div class="word-main">Could not load vocabulary</div><div class="word-sub">Make sure vocabulary.json is in the same folder and open the project with a local web server.</div>';
    $("card-back").classList.add("hidden");
    $("feedback").textContent = "Check the browser console for details.";
    updateStats();
  }
}

async function loadGrammar() {
  try {
    const response = await fetch("./grammar.json");
    if (!response.ok) throw new Error(`Could not load grammar.json (HTTP ${response.status})`);
    const data = await response.json();
    if (!Array.isArray(data)) throw new Error("grammar.json must contain a JSON array.");
    grammarTopics = data;
    $("grammar-total").textContent = grammarTopics.length;
    renderGrammarList();
  } catch (error) {
    console.error("Deutsch1000 grammar loading error:", error);
    $("grammar-total").textContent = "0";
    $("grammar-sidebar").innerHTML = '<div class="g-empty">语法内容加载失败，请确认 grammar.json 存在。</div>';
  }
}

loadGrammar();
loadVocabulary();

// PWA：注册 Service Worker（离线缓存）
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(err =>
      console.warn("Service Worker 注册失败：", err));
  });
}
