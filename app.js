// Life Dashboard front end.
// Tabs: home (summary), money, do (tasks + goals), food (calories).

const $ = (s, el = document) => el.querySelector(s);
const STORE = 'life-dashboard';
const SERVICE_END = new Date(2027, 8, 6); // 6 Sept 2027 (months are 0-based)
const ROTATION_DAYS = 21;

const num = (d = 0) => new Intl.NumberFormat('he-IL', { minimumFractionDigits: d, maximumFractionDigits: d });
const ils = (n, d = 2) => num(d).format(n ?? 0);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dayKey = (d) => { d = new Date(d); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
const startOfDay = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const shortDate = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
function ago(iso) {
  if (!iso) return 'never';
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

// ---------- Local data (everything lives on this phone, in localStorage) ----------
// Same routes the old server had (/api/...), handled here so the rest of the app is unchanged.

const DB_KEY = STORE + ':db';
const KEY_KEY = STORE + ':anthropic-key'; // kept apart from the data so backups never contain it
const DAY = 864e5;
const COLLECTIONS = ['wishlist', 'tasks', 'goals', 'meals'];
const DEFAULT_SETTINGS = {
  bankBalance: null, bankUpdatedAt: null,
  bitBalance: null, bitUpdatedAt: null,
  salaryManual: null, payday: 10,
  calorieGoal: 2200,
};
const FIELDS = {
  wishlist: { name: 'string', price: 'number', link: 'string', priority: 'number', bought: 'boolean' },
  tasks: { title: 'string', done: 'boolean', due: 'string' },
  goals: { title: 'string', current: 'number', target: 'number', unit: 'string', deadline: 'string' },
  meals: { name: 'string', calories: 'number', protein: 'number', carbs: 'number', fat: 'number', items: 'array', date: 'string', source: 'string' },
};
const SETTINGS_FIELDS = { bankBalance: 'number', bitBalance: 'number', salaryManual: 'number', payday: 'number', calorieGoal: 'number' };

function normalizeDb(saved = {}) {
  const out = { settings: { ...DEFAULT_SETTINGS, ...(saved.settings || {}) } };
  for (const c of COLLECTIONS) out[c] = Array.isArray(saved[c]) ? saved[c] : [];
  return out;
}
let db = normalizeDb(JSON.parse(localStorage.getItem(DB_KEY) || '{}'));
const saveDb = () => localStorage.setItem(DB_KEY, JSON.stringify(db));
const apiKey = () => localStorage.getItem(KEY_KEY) || '';

function pick(body, spec) {
  const out = {};
  for (const [k, type] of Object.entries(spec)) {
    if (!(k in body)) continue;
    const v = body[k];
    if (v === null || (type === 'array' ? Array.isArray(v) : typeof v === type && (type !== 'number' || Number.isFinite(v)))) {
      out[k] = typeof v === 'string' ? v.slice(0, 500) : v;
    }
  }
  return out;
}

function salaryInfo() {
  const s = db.settings;
  const now = new Date();
  const payday = Math.min(Math.max(Math.round(s.payday || 10), 1), 28);
  let next = new Date(now.getFullYear(), now.getMonth(), payday);
  if (next < startOfDay(now)) next = new Date(now.getFullYear(), now.getMonth() + 1, payday);
  return { manual: s.salaryManual, nextPayday: next.toISOString(), daysToPayday: Math.round((next - startOfDay(now)) / DAY) };
}

function stats() {
  const s = db.settings;
  return {
    ...db,
    bank: { accounts: [{ balance: s.bankBalance }], updatedAt: s.bankUpdatedAt },
    salary: salaryInfo(),
    calorieAI: !!apiKey(),
  };
}

let S = stats();
let tab = localStorage.getItem(STORE + ':tab') || 'home';
const ui = { showDoneTasks: false, selDay: null };

async function api(path, method = 'GET', body = {}) {
  const parts = path.split('/').filter(Boolean).slice(1); // after "api"
  const now = new Date().toISOString();
  if (parts[0] === 'meals' && parts[1] === 'analyze') return { meal: await analyzeMeal(body.image) };
  if (parts[0] === 'settings' && method === 'PATCH') {
    const patch = pick(body, SETTINGS_FIELDS);
    if ('bankBalance' in patch) patch.bankUpdatedAt = now;
    if ('bitBalance' in patch) patch.bitUpdatedAt = now;
    Object.assign(db.settings, patch);
  } else if (COLLECTIONS.includes(parts[0])) {
    const col = parts[0], list = db[col];
    if (parts.length === 1 && method === 'POST') {
      const item = { id: crypto.randomUUID(), createdAt: now, ...pick(body, FIELDS[col]) };
      if (col === 'meals') item.date ??= now;
      list.push(item);
    } else {
      const idx = list.findIndex((i) => i.id === parts[1]);
      if (idx === -1) throw new Error('Item not found');
      if (method === 'PATCH') {
        const patch = pick(body, FIELDS[col]);
        if (col === 'tasks' && 'done' in patch) patch.doneAt = patch.done ? now : null;
        Object.assign(list[idx], patch, { updatedAt: now });
      } else if (method === 'DELETE') list.splice(idx, 1);
    }
  }
  saveDb();
  S = stats();
  return S;
}
async function act(path, method, body) {
  try { await api(path, method, body); render(); } catch (e) { toast(e.message); }
}

// ---------- Meal photo analysis (Claude API, called straight from the phone) ----------

const MEAL_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['is_food', 'meal_name', 'items', 'total_calories', 'confidence', 'notes'],
  properties: {
    is_food: { type: 'boolean', description: 'false if the photo does not show food or drink' },
    meal_name: { type: 'string', description: 'Short name for the whole meal, e.g. "Chicken schnitzel with rice"' },
    items: { type: 'array', items: { type: 'object', additionalProperties: false,
      required: ['name', 'portion', 'calories', 'protein_g', 'carbs_g', 'fat_g'],
      properties: { name: { type: 'string' }, portion: { type: 'string', description: 'Estimated portion, e.g. "150 g" or "1 cup"' },
        calories: { type: 'number' }, protein_g: { type: 'number' }, carbs_g: { type: 'number' }, fat_g: { type: 'number' } } } },
    total_calories: { type: 'number' },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
    notes: { type: 'string', description: 'One short sentence on what was assumed (oil, sauce, hidden items). Empty if nothing.' },
  },
};
const MEAL_SYSTEM = `You estimate the nutrition of meals from photos for a personal calorie tracker.
Identify each distinct food or drink, estimate its portion from visual cues (plate size, utensils, hands),
and give realistic calories and macros. Include likely cooking oil and sauces. Israeli dishes are common
(e.g. shakshuka, schnitzel, hummus, sabich, bourekas, military-base meals). If the user adds a note,
trust it over the image (e.g. "only ate half"). Round calories to the nearest 5.`;

async function analyzeMeal(image) {
  const m = /^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/.exec(image || '');
  if (!m) throw new Error('Send a JPEG, PNG, WebP or GIF image.');
  // The SDK is loaded only when you snap a photo, so the rest of the app works offline.
  const { default: Anthropic } = await import('https://esm.sh/@anthropic-ai/sdk@1.20.0');
  const client = new Anthropic({ apiKey: apiKey(), dangerouslyAllowBrowser: true }); // the key never leaves this phone except to Anthropic
  let response;
  try {
    response = await client.beta.messages.create({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: MEAL_SCHEMA } },
      // If a safety check declines the request, the API retries on a fallback model automatically.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: MEAL_SYSTEM,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } },
        { type: 'text', text: 'Estimate this meal.' },
      ] }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error('Your Anthropic API key was rejected. Check it in Settings.');
    if (e instanceof Anthropic.RateLimitError) throw new Error('Too many requests right now. Try again in a minute.');
    if (e instanceof Anthropic.APIError) throw new Error(`Claude API error ${e.status ?? ''}: ${e.message}`);
    throw new Error("Couldn't reach Claude. Are you online?");
  }
  if (response.stop_reason === 'refusal') throw new Error('Claude could not analyze this photo.');
  const text = response.content.find((b) => b.type === 'text')?.text;
  let meal;
  try { meal = JSON.parse(text); } catch { throw new Error('Could not read the result. Try again.'); }
  if (!meal.is_food) throw new Error("That doesn't look like food.");
  return meal;
}

// ---------- Backup ----------

function exportBackup() {
  const blob = new Blob([JSON.stringify({ app: 'life-dashboard', exportedAt: new Date().toISOString(), ...db }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `life-dashboard-backup-${new Date().toLocaleDateString('en-CA')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  localStorage.setItem(STORE + ':backedUpAt', new Date().toISOString());
  render();
}
async function importBackup(file) {
  let saved;
  try { saved = JSON.parse(await file.text()); } catch { return toast("That file isn't a backup"); }
  if (!saved || typeof saved !== 'object' || !saved.settings) return toast("That file isn't a backup");
  if (!confirm('Replace everything on this phone with the backup?')) return;
  db = normalizeDb(saved); saveDb(); S = stats(); render(); toast('Backup restored');
}

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---------- Derived values ----------

function countdown() {
  const days = Math.max(0, Math.round((startOfDay(SERVICE_END) - startOfDay()) / 864e5));
  return { days, rotations: Math.ceil(days / ROTATION_DAYS), weeks: Math.floor(days / 7) };
}
const bankTotal = () => (S?.bank?.accounts || []).reduce((s, a) => s + (a.balance ?? 0), 0);
const hasBalance = () => (S?.bank?.accounts || []).some((a) => a.balance != null);
function mealsOn(day) { return (S?.meals || []).filter((m) => dayKey(m.date) === dayKey(day)); }
function caloriesOn(day) { return mealsOn(day).reduce((s, m) => s + (m.calories || 0), 0); }
const goalStep = (g) => 10 ** Math.max(0, Math.floor(Math.log10(Math.max(1, g.target || 1))) - 2);
function goalPct(g) { return g.target ? Math.max(0, Math.min(100, (g.current / g.target) * 100)) : 0; }

// ---------- Cards ----------

const head = (title, right = '') => `<div class="card-head"><h2>${title}</h2>${right}</div>`;
const bar = (pct, over) => `<div class="bar${over ? ' over' : ''}" role="progressbar" aria-valuenow="${Math.round(pct)}" aria-valuemin="0" aria-valuemax="100"><i style="width:${Math.min(100, pct)}%"></i></div>`;

function balanceCard(compact) {
  const b = S?.bank;
  const total = bankTotal();
  const amount = hasBalance()
    ? `<div class="big ${total < 0 ? 'neg' : ''}"><span class="cur">₪</span>${ils(total)}</div>`
    : '<div class="big">—</div>';
  const bit = S?.settings?.bitBalance;
  return `<button class="card" data-act="edit-bank">
    ${head('🏦 Bank balance', compact ? '<span>Discount</span>' : '<span class="chip">Edit</span>')}
    ${amount}
    <div class="sub">${hasBalance() ? 'Updated ' + ago(b?.updatedAt) : 'Tap to enter your balance'}</div>
    ${!compact && bit != null && hasBalance() ? `<div class="sub">With Bit: ₪${ils(total + bit)}</div>` : ''}
  </button>`;
}

function bitCard(compact) {
  const s = S?.settings || {};
  return `<button class="card" data-act="edit-bit">
    ${head('💸 Bit', compact ? '' : '<span class="chip">Edit</span>')}
    <div class="${compact ? 'mid' : 'big'}">${s.bitBalance == null ? '—' : `<span class="cur">₪</span>${ils(s.bitBalance)}`}</div>
    <div class="sub">${s.bitBalance == null ? 'Tap to enter your balance' : 'Updated ' + ago(s.bitUpdatedAt)}</div>
  </button>`;
}

function salaryCard(compact) {
  const sal = S?.salary || {};
  const amount = sal.manual;
  const when = sal.daysToPayday === 0 ? 'today' : sal.daysToPayday === 1 ? 'tomorrow' : `in ${sal.daysToPayday} days`;
  if (compact) return `<button class="card" data-go="money">${head('💼 Payday')}
    <div class="mid">${sal.daysToPayday ?? '—'}<span class="cur"> days</span></div><div class="sub">${sal.nextPayday ? shortDate(sal.nextPayday) : ''}</div></button>`;
  return `<article class="card">${head('💼 Salary', '<button class="chip" data-act="edit-salary">Settings</button>')}
    <div class="big">${amount == null ? '—' : `<span class="cur">₪</span>${ils(amount)}`}</div>
    <div class="sub">${amount == null ? 'Tap Settings to enter your salary' : 'Monthly'} · next payday ${when}</div>
  </article>`;
}

function wishlistCard() {
  const items = [...(S?.wishlist || [])].sort((a, b) => (a.bought - b.bought) || ((a.priority ?? 3) - (b.priority ?? 3)));
  const open = items.filter((i) => !i.bought);
  const total = open.reduce((s, i) => s + (i.price || 0), 0);
  const stars = (p) => '★'.repeat(4 - Math.min(3, Math.max(1, p ?? 3)));
  const rows = items.map((i) => `<li class="${i.bought ? 'done' : ''}">
    <button class="check ${i.bought ? 'on' : ''}" data-act="toggle-wish" data-id="${i.id}" aria-label="Mark bought">${i.bought ? '✓' : ''}</button>
    <button class="main" style="text-align:start" data-act="edit-wish" data-id="${i.id}"><div class="desc">${esc(i.name)}</div>
      <div class="meta">${stars(i.priority)}${i.link ? ' · link' : ''}</div></button>
    <div class="amt">${i.price != null ? '₪' + ils(i.price, 0) : ''}</div></li>`).join('');
  return `<article class="card">${head('🎁 Wishlist', '<button class="chip add" data-act="add-wish">+ Add</button>')}
    ${open.length ? `<div class="sub">${open.length} item${open.length > 1 ? 's' : ''} · ₪${ils(total, 0)} total${hasBalance() ? ` · ${Math.round((total / Math.max(1, bankTotal())) * 100)}% of balance` : ''}</div>` : ''}
    ${rows ? `<ul class="list">${rows}</ul>` : '<div class="empty">Nothing yet. Add something you want.</div>'}
  </article>`;
}

function countdownCard() {
  const c = countdown();
  return `<article class="card">${head('🎖️ Service ends', '<span>6 Sep 2027</span>')}
    <div class="countdown">
      <div><div class="mid">${num().format(c.days)}</div><div class="sub">days left</div></div>
      <div><div class="mid">${c.rotations}</div><div class="sub he">סבבים שנשארו</div></div>
    </div>
    <div class="sub" style="margin-top:8px">${c.weeks} weeks · rotation = ${ROTATION_DAYS} days</div>
  </article>`;
}

function tasksCard(compact) {
  const tasks = S?.tasks || [];
  const open = tasks.filter((t) => !t.done).sort((a, b) => (a.due || '9').localeCompare(b.due || '9'));
  if (compact) return `<button class="card" data-go="do">${head('✅ Tasks')}
    <div class="mid">${open.length}<span class="cur"> open</span></div><div class="sub desc">${open[0] ? esc(open[0].title) : 'All done'}</div></button>`;
  const done = tasks.filter((t) => t.done).sort((a, b) => (b.doneAt || '').localeCompare(a.doneAt || ''));
  const today = dayKey(new Date());
  const row = (t) => `<li class="${t.done ? 'done' : ''}">
    <button class="check ${t.done ? 'on' : ''}" data-act="toggle-task" data-id="${t.id}" aria-label="Done">${t.done ? '✓' : ''}</button>
    <button class="main" style="text-align:start" data-act="edit-task" data-id="${t.id}"><div class="desc">${esc(t.title)}</div>
      ${t.due ? `<div class="meta ${!t.done && new Date(t.due) < startOfDay() ? 'neg' : ''}">${dayKey(t.due) === today ? 'Today' : 'Due ' + shortDate(t.due)}</div>` : ''}</button></li>`;
  return `<article class="card">${head('✅ Tasks', `<span>${open.length} open</span>`)}
    <form class="snap" data-form="quick-task"><input name="title" placeholder="Add a task…" autocomplete="off" style="flex:3;padding:10px 12px;border-radius:12px;border:1px solid var(--line);background:var(--bg)"><button class="primary" style="flex:1">Add</button></form>
    ${open.length ? `<ul class="list">${open.map(row).join('')}</ul>` : '<div class="empty">No open tasks 🎉</div>'}
    ${done.length ? `<button class="more" data-act="toggle-done">${ui.showDoneTasks ? 'Hide' : 'Show'} completed (${done.length})</button>` : ''}
    ${ui.showDoneTasks ? `<ul class="list">${done.slice(0, 30).map(row).join('')}</ul>` : ''}
  </article>`;
}

function goalsCard(compact) {
  const goals = S?.goals || [];
  if (compact) {
    if (!goals.length) return '';
    return `<button class="card" data-go="do">${head('🎯 Goals')}
      ${goals.slice(0, 3).map((g) => `<div style="margin-top:10px"><div class="goal-row"><span class="desc he" style="font-size:14px">${esc(g.title)}</span><span class="sub">${Math.round(goalPct(g))}%</span></div>${bar(goalPct(g))}</div>`).join('')}
    </button>`;
  }
  const rows = goals.map((g) => `<div class="goal">
    <div class="goal-row">
      <button class="main" style="text-align:start" data-act="edit-goal" data-id="${g.id}"><div class="desc he" style="font-weight:600">${esc(g.title)}</div>
        <div class="meta">${num().format(g.current ?? 0)} / ${num().format(g.target ?? 0)} ${esc(g.unit || '')}${g.deadline ? ' · by ' + shortDate(g.deadline) : ''}</div></button>
      <div class="steppers"><button data-act="goal-step" data-id="${g.id}" data-step="-1" aria-label="Decrease by ${goalStep(g)}">−</button><button data-act="goal-step" data-id="${g.id}" data-step="1" aria-label="Increase by ${goalStep(g)}">+</button></div>
    </div>
    ${bar(goalPct(g))}
  </div>`).join('');
  return `<article class="card">${head('🎯 Goals & progress', '<button class="chip add" data-act="add-goal">+ Add</button>')}
    ${rows || '<div class="empty">Set a goal, like "Run 100 km" or "Save ₪20,000".</div>'}
  </article>`;
}

function caloriesCard(compact) {
  const goal = S?.settings?.calorieGoal || 2000;
  const todayMeals = mealsOn(new Date());
  const kcal = todayMeals.reduce((s, m) => s + (m.calories || 0), 0);
  const pct = (kcal / goal) * 100;
  if (compact) return `<button class="card" data-go="food">${head('🍽️ Calories')}
    <div class="mid">${num().format(kcal)}<span class="cur"> / ${num().format(goal)}</span></div>${bar(pct, pct > 100)}</button>`;
  const sum = (k) => Math.round(todayMeals.reduce((s, m) => s + (m[k] || 0), 0));
  const left = goal - kcal;
  return `<article class="card">${head('🍽️ Today', `<button class="chip" data-act="edit-calgoal">Goal ${num().format(goal)}</button>`)}
    <div class="big">${num().format(kcal)}<span class="cur"> kcal</span></div>
    <div class="sub">${left >= 0 ? `${num().format(left)} left` : `${num().format(-left)} over goal`}</div>
    ${bar(pct, pct > 100)}
    <div class="macros"><div><b>${sum('protein')} g</b>Protein</div><div><b>${sum('carbs')} g</b>Carbs</div><div><b>${sum('fat')} g</b>Fat</div></div>
    <div class="snap">
      <button class="primary" data-act="snap">📷 Snap a meal</button>
      <button class="secondary" data-act="add-meal">+ Manual</button>
    </div>
    ${!S?.calorieAI ? '<div class="sub" style="margin-top:8px">Photo analysis needs your Anthropic API key. Tap 📷 to add it.</div>' : ''}
  </article>`;
}

function mealsCard() {
  const day = ui.selDay ? new Date(ui.selDay) : new Date();
  const meals = mealsOn(day).sort((a, b) => new Date(a.date) - new Date(b.date));
  const rows = meals.map((m) => `<li><button class="main" style="text-align:start" data-act="edit-meal" data-id="${m.id}">
      <div class="desc">${m.source === 'photo' ? '📷 ' : ''}${esc(m.name)}</div>
      <div class="meta">${new Date(m.date).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}${m.protein != null ? ` · P ${Math.round(m.protein)} · C ${Math.round(m.carbs || 0)} · F ${Math.round(m.fat || 0)}` : ''}</div></button>
      <div class="amt">${num().format(m.calories || 0)} kcal</div></li>`).join('');
  const label = dayKey(day) === dayKey(new Date()) ? 'Meals today' : 'Meals · ' + shortDate(day);
  return `<article class="card">${head('🥗 ' + label)}
    ${rows ? `<ul class="list">${rows}</ul>` : '<div class="empty">No meals logged.</div>'}</article>`;
}

function weekCard() {
  const goal = S?.settings?.calorieGoal || 2000;
  const days = [...Array(7)].map((_, i) => { const d = startOfDay(); d.setDate(d.getDate() - 6 + i); return d; });
  const vals = days.map(caloriesOn);
  const max = Math.max(goal * 1.2, ...vals);
  const sel = ui.selDay ? dayKey(ui.selDay) : dayKey(new Date());
  const selIdx = Math.max(0, days.findIndex((d) => dayKey(d) === sel));
  const logged = vals.filter((v) => v > 0);
  const avg = logged.length ? Math.round(logged.reduce((a, b) => a + b, 0) / logged.length) : 0;
  return `<article class="card">${head('📊 Last 7 days', `<span>avg ${num().format(avg)} kcal</span>`)}
    <div class="sub">${days[selIdx].toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' })}: <b style="color:var(--text)">${num().format(vals[selIdx])} kcal</b></div>
    <div class="week" role="img" aria-label="Calories for the last 7 days">
      <div class="goal-line" style="bottom:calc(${(goal / max) * 100}% * (110 - 18) / 110 + 18px)" title="Goal"></div>
      ${days.map((d, i) => `<button class="col ${vals[i] > goal ? 'over' : ''} ${i === selIdx ? 'sel' : ''}" data-act="sel-day" data-day="${d.toISOString()}" aria-label="${d.toDateString()}: ${vals[i]} kcal">
        <i style="height:${(vals[i] / max) * 92}px"></i><span>${d.toLocaleDateString('en-GB', { weekday: 'narrow' })}</span></button>`).join('')}
    </div>
    <div class="sub" style="margin-top:6px">Dashed line = daily goal. Tap a day to see its meals.</div>
  </article>`;
}

function backupCard() {
  const at = localStorage.getItem(STORE + ':backedUpAt');
  return `<article class="card">${head('💾 Backup & settings')}
    <div class="sub">Your data is saved only on this phone. ${at ? 'Last backup ' + ago(at) + '.' : 'No backup yet.'}</div>
    <div class="snap">
      <button class="primary" data-act="export">Save backup</button>
      <button class="secondary" data-act="import">Restore</button>
    </div>
    <button class="more" data-act="edit-key">${apiKey() ? 'Change' : 'Add'} Anthropic API key (for meal photos)</button>
  </article>`;
}

// ---------- Views ----------

const VIEWS = {
  home: { title: 'Life Dashboard', html: () => `
    ${balanceCard(true)}
    ${countdownCard()}
    <div class="grid2">${caloriesCard(true)}${tasksCard(true)}${salaryCard(true)}${bitCard(true)}</div>
    ${goalsCard(true)}
    ${backupCard()}` },
  money: { title: 'Money', html: () => `${balanceCard()}${bitCard()}${salaryCard()}${wishlistCard()}` },
  do: { title: 'Tasks & Goals', html: () => `${tasksCard()}${goalsCard()}` },
  food: { title: 'Calories', html: () => `${caloriesCard()}${mealsCard()}${weekCard()}` },
};

function render() {
  const v = VIEWS[tab] || VIEWS.home;
  $('#title').textContent = v.title;
  $('#view').innerHTML = v.html();
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
}

function go(t) { tab = t; localStorage.setItem(STORE + ':tab', t); render(); scrollTo(0, 0); }

// ---------- Bottom sheet forms ----------

function sheet({ title, fields = [], html = '', submit = 'Save', onSubmit, onDelete }) {
  const dlg = $('#sheet');
  dlg.innerHTML = `<form class="sheet-body" method="dialog">
    <h3>${esc(title)}</h3>${html}
    ${fields.map((f) => `<label class="field"><span>${esc(f.label)}</span>
      ${f.type === 'select'
        ? `<select name="${f.key}">${f.options.map(([v, l]) => `<option value="${v}" ${String(f.value) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`
        : `<input name="${f.key}" type="${f.type || 'text'}" ${f.type === 'number' ? `inputmode="decimal" step="${f.step || 'any'}"` : ''} value="${esc(f.value ?? '')}" placeholder="${esc(f.placeholder || '')}" ${f.required ? 'required' : ''} dir="auto">`}</label>`).join('')}
    <div class="sheet-actions">
      ${onDelete ? '<button type="button" class="danger" data-del>Delete</button>' : ''}
      <button type="button" class="secondary" data-cancel>Cancel</button>
      <button type="submit" class="primary">${esc(submit)}</button>
    </div></form>`;
  const form = $('form', dlg);
  $('[data-cancel]', dlg).onclick = () => dlg.close();
  if (onDelete) $('[data-del]', dlg).onclick = async () => { if (confirm('Delete this?')) { dlg.close(); await onDelete(); } };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const out = {};
    for (const f of fields) {
      const raw = form.elements[f.key].value.trim();
      out[f.key] = f.type === 'number' || f.numeric ? (raw === '' ? null : Number(raw)) : f.type === 'date' ? (raw ? new Date(raw + 'T12:00').toISOString() : null) : raw;
    }
    dlg.close();
    await onSubmit(out);
  };
  dlg.showModal();
}
const dateVal = (iso) => (iso ? new Date(iso).toLocaleDateString('en-CA') : '');
const find = (col, id) => (S?.[col] || []).find((i) => i.id === id);

const wishFields = (i = {}) => [
  { key: 'name', label: 'What', value: i.name, required: true, placeholder: 'e.g. AirPods Pro' },
  { key: 'price', label: 'Price (₪)', type: 'number', value: i.price },
  { key: 'priority', label: 'Priority', type: 'select', numeric: true, value: i.priority ?? 2, options: [[1, '★★★ Must have'], [2, '★★ Want'], [3, '★ Nice to have']] },
  { key: 'link', label: 'Link (optional)', type: 'url', value: i.link },
];
const goalFields = (g = {}) => [
  { key: 'title', label: 'Goal', value: g.title, required: true, placeholder: 'e.g. Run 100 km' },
  { key: 'current', label: 'Current', type: 'number', value: g.current ?? 0 },
  { key: 'target', label: 'Target', type: 'number', value: g.target, required: true },
  { key: 'unit', label: 'Unit', value: g.unit, placeholder: 'km, ₪, books…' },
  { key: 'deadline', label: 'Deadline (optional)', type: 'date', value: dateVal(g.deadline) },
];
const mealFields = (m = {}) => [
  { key: 'name', label: 'Meal', value: m.name, required: true },
  { key: 'calories', label: 'Calories', type: 'number', value: m.calories != null ? Math.round(m.calories) : '', required: true },
  { key: 'protein', label: 'Protein (g)', type: 'number', value: m.protein != null ? Math.round(m.protein) : '' },
  { key: 'carbs', label: 'Carbs (g)', type: 'number', value: m.carbs != null ? Math.round(m.carbs) : '' },
  { key: 'fat', label: 'Fat (g)', type: 'number', value: m.fat != null ? Math.round(m.fat) : '' },
];

// ---------- Meal photo flow ----------

function shrinkImage(file, max = 1280) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Couldn't read that photo")); };
    img.src = url;
  });
}

async function onPhoto(file) {
  let image;
  try { image = await shrinkImage(file); } catch (e) { return toast(e.message); }
  const dlg = $('#sheet');
  dlg.innerHTML = `<div class="sheet-body"><h3>Analyzing your meal…</h3><img class="thumb" src="${image}" alt="">
    <div class="skeleton" style="width:100%"></div><div class="skeleton" style="width:70%"></div></div>`;
  dlg.showModal();
  let meal;
  try { ({ meal } = await api('/api/meals/analyze', 'POST', { image })); }
  catch (e) { dlg.close(); return toast(e.message); }
  const items = meal.items || [];
  const totals = { protein: 0, carbs: 0, fat: 0 };
  items.forEach((i) => { totals.protein += i.protein_g || 0; totals.carbs += i.carbs_g || 0; totals.fat += i.fat_g || 0; });
  sheet({
    title: 'Log this meal?',
    html: `<img class="thumb" src="${image}" alt="">
      <ul class="list" style="margin:0 0 12px">${items.map((i) => `<li><div class="main"><div class="desc">${esc(i.name)}</div><div class="meta">${esc(i.portion)}</div></div><div class="amt">${num().format(i.calories)} kcal</div></li>`).join('')}</ul>
      <div class="sub" style="margin-bottom:12px">Confidence: ${esc(meal.confidence)}${meal.notes ? ' · ' + esc(meal.notes.replace(/\.$/, '')) : ''}. Adjust anything below before saving.</div>`,
    fields: mealFields({ name: meal.meal_name, calories: meal.total_calories, ...totals }),
    submit: 'Log meal',
    onSubmit: (v) => act('/api/meals', 'POST', { ...v, source: 'photo', date: new Date().toISOString(),
      items: items.map((i) => ({ name: i.name, portion: i.portion, calories: i.calories })) }),
  });
}

// ---------- Actions ----------

const ACTIONS = {
  export: exportBackup,
  import: () => { $('#import-file').value = ''; $('#import-file').click(); },
  'edit-key': () => editKey(),
  'edit-bank': () => sheet({ title: 'Bank balance', fields: [{ key: 'bankBalance', label: 'Current balance in Discount (₪)', type: 'number', value: S?.settings?.bankBalance, required: true }],
    html: '<div class="sub" style="margin-bottom:12px">Open the Discount app and copy your balance here.</div>',
    onSubmit: (v) => act('/api/settings', 'PATCH', v) }),
  'toggle-done': () => { ui.showDoneTasks = !ui.showDoneTasks; render(); },
  'sel-day': (el) => { ui.selDay = el.dataset.day; render(); },

  'edit-bit': () => sheet({ title: 'Bit balance', fields: [{ key: 'bitBalance', label: 'Current balance in Bit (₪)', type: 'number', value: S?.settings?.bitBalance, required: true }],
    html: '<div class="sub" style="margin-bottom:12px">Bit has no public API, so open the Bit app and copy the balance here.</div>',
    onSubmit: (v) => act('/api/settings', 'PATCH', v) }),
  'edit-salary': () => sheet({ title: 'Salary settings', fields: [
    { key: 'salaryManual', label: 'Monthly salary (₪)', type: 'number', value: S?.settings?.salaryManual },
    { key: 'payday', label: 'Payday (day of month)', type: 'number', step: 1, value: S?.settings?.payday },
  ], onSubmit: (v) => act('/api/settings', 'PATCH', v) }),
  'edit-calgoal': () => sheet({ title: 'Daily calorie goal', fields: [{ key: 'calorieGoal', label: 'kcal per day', type: 'number', step: 50, value: S?.settings?.calorieGoal, required: true }],
    onSubmit: (v) => act('/api/settings', 'PATCH', v) }),

  'add-wish': () => sheet({ title: 'Add to wishlist', fields: wishFields(), submit: 'Add', onSubmit: (v) => act('/api/wishlist', 'POST', { ...v, bought: false }) }),
  'edit-wish': (el) => { const i = find('wishlist', el.dataset.id); sheet({ title: 'Edit wish', fields: wishFields(i),
    html: i.link ? `<p><a href="${esc(i.link)}" target="_blank" rel="noopener" style="color:var(--accent)">Open link ↗</a></p>` : '',
    onSubmit: (v) => act('/api/wishlist/' + i.id, 'PATCH', v), onDelete: () => act('/api/wishlist/' + i.id, 'DELETE') }); },
  'toggle-wish': (el) => act('/api/wishlist/' + el.dataset.id, 'PATCH', { bought: !find('wishlist', el.dataset.id).bought }),

  'toggle-task': (el) => act('/api/tasks/' + el.dataset.id, 'PATCH', { done: !find('tasks', el.dataset.id).done }),
  'edit-task': (el) => { const t = find('tasks', el.dataset.id); sheet({ title: 'Edit task', fields: [
    { key: 'title', label: 'Task', value: t.title, required: true }, { key: 'due', label: 'Due date (optional)', type: 'date', value: dateVal(t.due) }],
    onSubmit: (v) => act('/api/tasks/' + t.id, 'PATCH', v), onDelete: () => act('/api/tasks/' + t.id, 'DELETE') }); },

  'add-goal': () => sheet({ title: 'New goal', fields: goalFields(), submit: 'Add', onSubmit: (v) => act('/api/goals', 'POST', v) }),
  'edit-goal': (el) => { const g = find('goals', el.dataset.id); sheet({ title: 'Edit goal', fields: goalFields(g),
    onSubmit: (v) => act('/api/goals/' + g.id, 'PATCH', v), onDelete: () => act('/api/goals/' + g.id, 'DELETE') }); },
  'goal-step': (el) => { const g = find('goals', el.dataset.id); act('/api/goals/' + g.id, 'PATCH', { current: Math.max(0, (g.current || 0) + Number(el.dataset.step) * goalStep(g)) }); },

  snap: () => { if (!apiKey()) return editKey(true); $('#photo').value = ''; $('#photo').click(); },
  'add-meal': () => sheet({ title: 'Log a meal', fields: mealFields(), submit: 'Log', onSubmit: (v) => act('/api/meals', 'POST', { ...v, source: 'manual', date: new Date().toISOString() }) }),
  'edit-meal': (el) => { const m = find('meals', el.dataset.id); sheet({ title: 'Edit meal', fields: mealFields(m),
    onSubmit: (v) => act('/api/meals/' + m.id, 'PATCH', v), onDelete: () => act('/api/meals/' + m.id, 'DELETE') }); },
};

document.addEventListener('click', (e) => {
  const goEl = e.target.closest('[data-go]');
  if (goEl) return go(goEl.dataset.go);
  const el = e.target.closest('[data-act]');
  if (el && ACTIONS[el.dataset.act]) { e.preventDefault(); ACTIONS[el.dataset.act](el); }
});
document.addEventListener('submit', (e) => {
  if (e.target.dataset.form !== 'quick-task') return;
  e.preventDefault();
  const title = e.target.elements.title.value.trim();
  if (title) act('/api/tasks', 'POST', { title, done: false });
});
$('#photo').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) onPhoto(f); });
$('#import-file').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) importBackup(f); });

function editKey(thenSnap) {
  sheet({ title: 'Anthropic API key', submit: 'Save',
    html: `<div class="sub" style="margin-bottom:12px">Meal photos are sent from this phone to Claude to estimate calories (a few cents each).
      Get a key at console.anthropic.com → API keys. It's stored only on this phone and isn't included in backups.
      ${apiKey() ? 'Leave it empty and save to remove the key.' : ''}</div>`,
    fields: [{ key: 'key', label: 'API key', type: 'password', placeholder: apiKey() ? '•••• saved' : 'sk-ant-…' }],
    onSubmit: ({ key }) => {
      if (key) localStorage.setItem(KEY_KEY, key); else localStorage.removeItem(KEY_KEY);
      S = stats(); render();
      if (key && thenSnap) { $('#photo').value = ''; $('#photo').click(); }
    } });
}
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => go(b.dataset.tab)));
$('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') e.target.close(); }); // tap backdrop to close

// ---------- Boot ----------

$('#today').textContent = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('#sheet').open) { S = stats(); render(); } }); // new day, payday, countdown
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
if (navigator.storage?.persist) navigator.storage.persist(); // ask the browser not to clear this data
render();
