import { drawWrapped, wrappedBlob } from './wrapped.js?v=17';
import { jingle, wireSoundToggle } from './sound.js?v=17';
// Secret Santa, Sorted: the web app. No framework and no build step.
// Pages live in the URL hash, so private links never reach server logs:
//   #/                     start page
//   #/join/<group>/<code>  invite link
//   #/me/<token>           a person's private page and envelope
//   #/admin/<token>        the organizer's page

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');
const dialog = document.getElementById('confirm');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

let renderTicket = 0;
let pollTimer = null;

// ---- Small helpers ---------------------------------------------------------

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);

function money(amount, currency = 'INR') {
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount);
  } catch {
    return `${currency} ${amount}`;
  }
}

const parseDay = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const startOfToday = () => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
};
const longDay = (date) => date.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
const formatDay = (iso) => longDay(parseDay(iso));
const shortDay = (iso) => parseDay(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
const toIso = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function countdown(iso) {
  const days = Math.round((parseDay(iso) - startOfToday()) / 86_400_000);
  if (days > 1) return `${days} days`;
  if (days === 1) return 'Tomorrow';
  if (days === 0) return 'Today';
  return 'Done';
}

function nextChristmas() {
  const now = new Date();
  const year = now > new Date(now.getFullYear(), 11, 25, 23, 59) ? now.getFullYear() + 1 : now.getFullYear();
  return `${year}-12-25`;
}

function shippingHint(me, recipient, exchangeDate) {
  const from = (me.city || '').trim();
  const to = (recipient.city || '').trim();
  if (!from || !to) return '';
  if (from.toLowerCase() === to.toLowerCase()) {
    return `You're both in ${to}, so you can hand it over on the day.`;
  }
  const shipBy = parseDay(exchangeDate);
  shipBy.setDate(shipBy.getDate() - 5);
  if (shipBy >= startOfToday()) {
    return `${recipient.name} is in ${to} and you're in ${from}. Courier it by ${longDay(shipBy)} so it arrives in time.`;
  }
  return `${recipient.name} is in ${to} and you're in ${from}. Courier it as soon as you can, or send something digital.`;
}

// Escape text, turning http(s) links into real links that open in a new
// tab. Everything else stays plain text.
function linkify(raw) {
  const text = String(raw ?? '');
  const pattern = /https?:\/\/[^\s<>"']+/g;
  let out = '';
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    let url = match[0];
    const trail = url.match(/[.,;:!?)\]]+$/);
    if (trail) url = url.slice(0, -trail[0].length);
    let shown = url.replace(/^https?:\/\/(www\.)?/, '');
    if (shown.length > 42) shown = `${shown.slice(0, 40)}…`;
    out += esc(text.slice(last, match.index));
    out += `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(shown)}</a>`;
    last = match.index + url.length;
  }
  return out + esc(text.slice(last));
}

// A calendar file for swap day, made in the browser. Event titles never
// name anyone, in case the calendar is shared. Calendar apps treat a matching
// UID as the same event, so each group needs its own.
function calendarFile(group, groupId, shipBy) {
  const day = (iso) => iso.replaceAll('-', '');
  const nextDay = (iso) => {
    const d = parseDay(iso);
    d.setDate(d.getDate() + 1);
    return toIso(d);
  };
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const clean = (value) => String(value).replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\r?\n/g, ' ');
  const event = (iso, summary, description, uid) => [
    'BEGIN:VEVENT',
    `UID:${uid}@secret-santa-sorted`,
    `DTSTAMP:${stamp}`,
    `DTSTART;VALUE=DATE:${day(iso)}`,
    `DTEND;VALUE=DATE:${day(nextDay(iso))}`,
    `SUMMARY:${clean(summary)}`,
    `DESCRIPTION:${clean(description)}`,
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${clean(summary)}`,
    'TRIGGER:-PT15H',
    'END:VALARM',
    'END:VEVENT',
  ];
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Secret Santa Sorted//EN',
    'CALSCALE:GREGORIAN',
    ...event(group.exchangeDate, `Secret Santa: ${group.name}`, `Gift swap day. Budget ${money(group.budget, group.currency)}.`, `swap-${groupId}`),
    ...(shipBy
      ? event(shipBy, `Post your Secret Santa gift (${group.name})`, 'Courier it today so it arrives before swap day.', `ship-${groupId}`)
      : []),
    'END:VCALENDAR',
  ];
  return new Blob([lines.join('\r\n')], { type: 'text/calendar' });
}

function downloadCalendar(group, groupId, shipBy) {
  const url = URL.createObjectURL(calendarFile(group, groupId, shipBy));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'secret-santa.ics';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The day to courier a gift by, when giver and receiver are in different cities.
function shipByIso(me, recipient, exchangeDate) {
  const from = (me.city || '').trim().toLowerCase();
  const to = (recipient?.city || '').trim().toLowerCase();
  if (!from || !to || from === to) return null;
  const d = parseDay(exchangeDate);
  d.setDate(d.getDate() - 5);
  return d >= startOfToday() ? toIso(d) : null;
}

function sendToSelfHtml(link, groupName) {
  const message = `My private Secret Santa link for "${groupName}". Don't share it: it shows who I'm buying for. ${link}`;
  return `
    <a class="btn btn-quiet" href="https://wa.me/?text=${encodeURIComponent(message)}" target="_blank" rel="noopener noreferrer">Send to myself on WhatsApp</a>
    <a class="btn btn-quiet" href="mailto:?subject=${encodeURIComponent(`My Secret Santa link: ${groupName}`)}&body=${encodeURIComponent(message)}">Email it to myself</a>`;
}

const listNames = (names) =>
  names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

// Links this device has opened, so people can get back to their pages.
const saved = {
  key: 'santa.groups',
  all() {
    try {
      return JSON.parse(localStorage.getItem(this.key)) || {};
    } catch {
      return {};
    }
  },
  put(groupId, patch) {
    try {
      const all = this.all();
      all[groupId] = { ...all[groupId], ...patch, seenAt: Date.now() };
      localStorage.setItem(this.key, JSON.stringify(all));
    } catch {
      /* storage unavailable: the links still work */
    }
  },
};

// One-time notes carried across a page change.
const flash = {
  set(key) {
    try {
      sessionStorage.setItem(key, '1');
    } catch {
      /* ignore */
    }
  },
  take(key) {
    try {
      const value = sessionStorage.getItem(key);
      sessionStorage.removeItem(key);
      return value === '1';
    } catch {
      return false;
    }
  },
};

async function api(path, { method = 'GET', token, body } = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw Object.assign(new Error("Can't reach Secret Santa, Sorted. Check your connection and try again."), {
      status: 0,
    });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(data.error || 'Something went wrong. Try again.'), { status: res.status, data });
  }
  return data;
}

let toastTimer;
function toast(message) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3600);
}

function confirmAction({ title, body, action }) {
  return new Promise((resolve) => {
    if (typeof dialog.showModal !== 'function') {
      resolve(window.confirm(`${title}\n\n${body}`));
      return;
    }
    dialog.querySelector('#confirm-title').textContent = title;
    dialog.querySelector('#confirm-body').textContent = body;
    dialog.querySelector('#confirm-ok').textContent = action;
    dialog.returnValue = '';
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
    dialog.showModal();
  });
}

async function copyText(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.className = 'visually-hidden';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    toast(ok ? message : 'Select the link and copy it yourself.');
  }
}

async function busy(button, label, fn) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    return await fn();
  } finally {
    if (button.isConnected) {
      button.disabled = false;
      button.textContent = original;
    }
  }
}

function wireCopy(root = app) {
  root.querySelectorAll('[data-copy]').forEach((button) => {
    button.addEventListener('click', () => copyText(button.dataset.copy, button.dataset.copyMsg || 'Link copied.'));
  });
  root.querySelectorAll('.copy-row input').forEach((input) => {
    input.addEventListener('focus', () => input.select());
  });
}

// ---- Rendering plumbing ----------------------------------------------------

function begin() {
  stopPolling();
  return ++renderTicket;
}
const isCurrent = (ticket) => ticket === renderTicket;

function show(html, { wide = false } = {}) {
  app.classList.toggle('wide', wide);
  app.innerHTML = html;
}

function showProblem(err) {
  const title =
    err.status === 410
      ? "You're no longer in this group"
      : err.status === 401 || err.status === 404
        ? "This link doesn't work"
        : "That didn't load";
  show(`
    <section class="problem">
      <h1>${esc(title)}</h1>
      <p>${esc(err.message)}</p>
      <a class="btn" href="#/">Go to the start page</a>
    </section>`);
}

function startPolling(fn, ms = 10_000) {
  stopPolling();
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'visible') fn();
  }, ms);
}
function stopPolling() {
  clearInterval(pollTimer);
  pollTimer = null;
}

// Someone is mid-task (typing, choosing, confirming): don't redraw under them.
const userIsBusy = () => dialog.open || Boolean(document.activeElement?.closest('form'));

// ---- Shared pieces ---------------------------------------------------------

const factsHtml = (group) => `
  <ul class="facts">
    <li><span>Budget</span><strong>${esc(money(group.budget, group.currency))}</strong></li>
    <li><span>Swap day</span><strong>${esc(formatDay(group.exchangeDate))}</strong></li>
    <li><span>Time left</span><strong>${esc(countdown(group.exchangeDate))}</strong></li>
  </ul>`;

function envelopeHtml({ forName, stamp, state, cover = '', label = '' }) {
  return `
    <div class="envelope" data-state="${state}">
      <div class="envelope-inner">
        ${
          state === 'open'
            ? ''
            : `<div class="envelope-cover">
                 <div class="stamp" aria-hidden="true">${esc(stamp)}<small>Secret Santa</small></div>
                 <h2>For ${esc(forName)}</h2>
                 ${cover}
               </div>`
        }
        <div class="label" ${state === 'open' ? '' : 'hidden'}>${label}</div>
      </div>
    </div>`;
}

function labelHtml(recipient, group) {
  const wishlist = recipient.wishlist
    ? `<dd class="multiline">${linkify(recipient.wishlist)}</dd>`
    : `<dd class="empty">${esc(recipient.name)} hasn't added a wishlist yet. Check back closer to the day.</dd>`;
  return `
    <div class="postmark" aria-hidden="true">${esc(shortDay(group.exchangeDate))}<small>${esc(recipient.city || 'Santa')}</small></div>
    <p class="label-intro">You're buying a gift for</p>
    <p class="label-name" tabindex="-1">${esc(recipient.name)}</p>
    <dl class="label-fields">
      ${recipient.city ? `<div><dt>City</dt><dd>${esc(recipient.city)}</dd></div>` : ''}
      <div><dt>Budget</dt><dd>${esc(money(group.budget, group.currency))}</dd></div>
      <div><dt>Wishlist</dt>${wishlist}</div>
      ${recipient.notes ? `<div><dt>Delivery note</dt><dd class="multiline">${linkify(recipient.notes)}</dd></div>` : ''}
    </dl>`;
}

// The one animated moment: tearing the envelope open.
// Ask snow.js for a flurry of snow off the top of an element.
function snowBurst(el) {
  if (!el) return;
  const r = el.getBoundingClientRect();
  window.dispatchEvent(new CustomEvent('snowburst', { detail: { x: r.left, y: r.top, width: r.width } }));
}

function wireEnvelope(root, onOpen) {
  const button = root.querySelector('[data-open]');
  if (!button) return;
  button.addEventListener('click', () => {
    const envelope = button.closest('.envelope');
    const cover = envelope.querySelector('.envelope-cover');
    const label = envelope.querySelector('.label');
    button.disabled = true;
    label.hidden = false;
    envelope.dataset.state = 'open';
    snowBurst(envelope);
    jingle();

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      cover.remove();
      label.querySelector('.label-name')?.focus({ preventScroll: true });
    };
    if (reducedMotion.matches) finish();
    else {
      cover.addEventListener('transitionend', finish, { once: true });
      setTimeout(finish, 1100);
    }
    onOpen?.();
  });
}

// ---- Start page ------------------------------------------------------------

const SAMPLE = {
  recipient: {
    name: 'Meera',
    city: 'Pune',
    wishlist: 'A fat paperback I can lose a weekend to.\nFuzzy socks, the sillier the better.',
    notes: '',
  },
  group: { budget: 500, currency: 'INR', exchangeDate: nextChristmas() },
};

function savedGroupsHtml() {
  const entries = Object.entries(saved.all()).sort((a, b) => (b[1].seenAt || 0) - (a[1].seenAt || 0));
  if (!entries.length) return '';
  return `
    <section class="panel saved-panel">
      <h2>Your groups on this device</h2>
      <ul class="saved">
        ${entries
          .map(
            ([, g]) => `
          <li>
            <span class="saved-name">${esc(g.groupName || 'Untitled group')}</span>
            <span class="saved-links">
              ${g.admin ? `<a href="#/admin/${esc(g.admin)}">Organizer page</a>` : ''}
              ${g.me ? `<a href="#/me/${esc(g.me)}">My envelope</a>` : ''}
            </span>
          </li>`,
          )
          .join('')}
      </ul>
    </section>`;
}

function renderHome() {
  begin();
  show(
    `
    <section class="hero">
      <div>
        <h1>Draw names for your gift exchange, wherever your friends are.</h1>
        <p class="lede">Set a budget, send one invite link, and keep couples from drawing each other. Everyone sees only the person they're buying for, and that person's wishlist.</p>
        <div class="btn-row">
          <button type="button" class="btn btn-primary" data-scroll-to="start">Start a group</button>
        </div>
      </div>
      <figure class="hero-demo">
        ${envelopeHtml({
          forName: 'you',
          stamp: money(500),
          state: 'sealed',
          cover: `<p>Everyone's name goes in. You get one, and nobody else knows which.</p>
                  <button type="button" class="btn btn-quiet" data-open>Tear it open</button>`,
          label: labelHtml(SAMPLE.recipient, SAMPLE.group),
        })}
        <figcaption>This is what each person sees after the draw.</figcaption>
      </figure>
    </section>

    ${savedGroupsHtml()}

    <section class="steps" aria-labelledby="steps-title">
      <h2 id="steps-title">How it works</h2>
      <ol>
        <li><strong>Create a group</strong><p>Pick a budget and the day you'll swap gifts.</p></li>
        <li><strong>Send one invite link</strong><p>Friends join from any city and add a wishlist only their Santa can read.</p></li>
        <li><strong>Keep people apart</strong><p>Stop couples, siblings or flatmates from drawing each other.</p></li>
        <li><strong>Draw names</strong><p>Everyone opens their own envelope. The organizer never sees who drew whom.</p></li>
      </ol>
      <p class="steps-note">Someone drops out after the draw? The person who drew them gets a new name, at most one other envelope changes, and nobody finds out whose. Everyone else keeps the name they already have.</p>
    </section>

    <section class="panel create" id="start">
      <h2>Start a group</h2>
      <p class="panel-intro">You'll get an invite link for your friends and a private organizer page for you.</p>
      <form id="create-form" novalidate>
        <div class="field">
          <label for="g-name">Group name</label>
          <input id="g-name" name="name" type="text" maxlength="60" placeholder="Hostel B-wing, batch of 2027" required>
        </div>
        <div class="field">
          <label for="g-organizer">Your name</label>
          <input id="g-organizer" name="organizerName" type="text" maxlength="40" autocomplete="given-name" required>
        </div>
        <div class="form-row">
          <div class="field">
            <label for="g-budget">Budget per gift (₹)</label>
            <input id="g-budget" name="budget" type="number" inputmode="numeric" min="0" max="100000" step="50" value="500" required>
          </div>
          <div class="field">
            <label for="g-date">Swap day</label>
            <input id="g-date" name="exchangeDate" type="date" min="${toIso(new Date())}" value="${nextChristmas()}" required>
          </div>
        </div>
        <p class="form-error" role="alert"></p>
        <div class="btn-row"><button class="btn btn-primary" type="submit">Create group</button></div>
      </form>
    </section>`,
    { wide: true },
  );

  wireEnvelope(app.querySelector('.hero-demo'));

  app.querySelector('[data-scroll-to]').addEventListener('click', (event) => {
    const target = document.getElementById(event.currentTarget.dataset.scrollTo);
    target.scrollIntoView({ behavior: reducedMotion.matches ? 'auto' : 'smooth', block: 'start' });
    target.querySelector('input')?.focus({ preventScroll: true });
  });

  const form = app.querySelector('#create-form');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = form.querySelector('.form-error');
    error.textContent = '';
    const data = new FormData(form);
    const body = {
      name: String(data.get('name') || ''),
      organizerName: String(data.get('organizerName') || ''),
      budget: data.get('budget') === '' ? null : Number(data.get('budget')),
      exchangeDate: String(data.get('exchangeDate') || ''),
      currency: 'INR',
    };
    await busy(form.querySelector('[type=submit]'), 'Creating…', async () => {
      try {
        const res = await api('/groups', { method: 'POST', body });
        saved.put(res.groupId, { groupName: body.name.trim(), admin: res.adminToken });
        flash.set('santa.created');
        location.hash = `#/admin/${res.adminToken}`;
      } catch (err) {
        error.textContent = err.message;
      }
    });
  });
}

// ---- Invite page -----------------------------------------------------------

async function renderJoin(groupId, code) {
  const ticket = begin();
  show('<p class="loading">Loading…</p>');
  let data;
  try {
    data = await api(`/groups/${encodeURIComponent(groupId)}/invite?code=${encodeURIComponent(code)}`);
  } catch (err) {
    if (isCurrent(ticket)) showProblem(err);
    return;
  }
  if (!isCurrent(ticket)) return;

  const { group } = data;
  const mine = saved.all()[groupId];
  const joinedAlready = Boolean(mine?.me);
  const joinedCallout = joinedAlready
    ? `<section class="callout">
         <h2>You've already joined as ${esc(mine.myName || 'yourself')}</h2>
         <p>Your private page is saved on this device.</p>
         <a class="btn" href="#/me/${esc(mine.me)}">Open my page</a>
       </section>`
    : '';

  // After the reveal the API turns everyone away, so don't offer the form.
  if (group.revealed) {
    show(`
      <header class="page-head">
        <h1>${esc(group.name)}</h1>
        <p class="page-sub">The Santas have been revealed, so this group is closed and nobody else can join. If ${esc(group.organizerName)} runs it again next year, ask for the new invite link.</p>
      </header>
      ${joinedCallout}`);
    return;
  }

  const status =
    group.status === 'drawn'
      ? "Names have already been drawn, but you can still join. One person's envelope changes to include you, and everyone else's stays the same."
      : group.peopleCount === 0
        ? "Nobody has joined yet, so you'll be the first."
        : `${group.peopleCount} ${group.peopleCount === 1 ? 'person has' : 'people have'} joined so far.`;

  show(`
    <header class="page-head">
      <h1>Join ${esc(group.name)}</h1>
      <p class="page-sub">${esc(group.organizerName)} invited you to a Secret Santa.</p>
      ${factsHtml(group)}
    </header>

    ${joinedCallout}

    <section class="panel">
      <h2>${joinedAlready ? 'Add someone else' : 'Add yourself'}</h2>
      <p class="panel-intro">${esc(status)}</p>
      <form id="join-form" novalidate>
        <div class="field">
          <label for="j-name">Your name</label>
          <input id="j-name" name="name" type="text" maxlength="40" autocomplete="name" required>
        </div>
        <div class="field">
          <label for="j-city">City</label>
          <p class="hint" id="j-city-hint">Helps your Santa know whether to courier the gift.</p>
          <input id="j-city" name="city" type="text" maxlength="40" autocomplete="address-level2" aria-describedby="j-city-hint">
        </div>
        <div class="field">
          <label for="j-wish">Wishlist</label>
          <p class="hint" id="j-wish-hint">Only the person who draws you sees this. A few ideas at different prices help.</p>
          <textarea id="j-wish" name="wishlist" maxlength="1000" aria-describedby="j-wish-hint" placeholder="Books by Ruskin Bond&#10;Anything for my plants&#10;Good filter coffee"></textarea>
        </div>
        <div class="field">
          <label for="j-notes">Note for your Santa</label>
          <p class="hint" id="j-notes-hint">An address for a courier, or where to leave the gift. You can add it later.</p>
          <textarea id="j-notes" name="notes" maxlength="500" aria-describedby="j-notes-hint"></textarea>
        </div>
        <p class="form-error" role="alert"></p>
        <div class="btn-row"><button class="btn btn-primary" type="submit">Join group</button></div>
      </form>
    </section>`);

  const form = app.querySelector('#join-form');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = form.querySelector('.form-error');
    error.textContent = '';
    const data = new FormData(form);
    const body = Object.fromEntries(['name', 'city', 'wishlist', 'notes'].map((k) => [k, String(data.get(k) || '')]));
    await busy(form.querySelector('[type=submit]'), 'Joining…', async () => {
      try {
        const res = await api(`/groups/${encodeURIComponent(groupId)}/join`, {
          method: 'POST',
          body: { ...body, code },
        });
        saved.put(groupId, { groupName: group.name, me: res.token, myName: body.name.trim() });
        flash.set('santa.joined');
        location.hash = `#/me/${res.token}`;
      } catch (err) {
        error.textContent = err.message;
      }
    });
  });
}

// ---- A person's page -------------------------------------------------------

function drawAreaHtml({ group, me, draw, people }) {
  const stamp = money(group.budget, group.currency);
  if (!draw) {
    return envelopeHtml({
      forName: me.name,
      stamp,
      state: 'waiting',
      cover: `<p>${esc(group.organizerName)} hasn't drawn names yet. Your envelope arrives here as soon as they do.</p>
              <p class="cover-people">${people.length} joined: ${esc(listNames(people))}</p>`,
    });
  }
  const sealed = !me.opened || draw.updated;
  const hint = shippingHint(me, draw.recipient, group.exchangeDate);
  return `
    ${draw.updated ? `<p class="banner">Your draw changed after a change in the group. Open your envelope again to see who you're buying for now.</p>` : ''}
    ${envelopeHtml({
      forName: me.name,
      stamp,
      state: sealed ? 'sealed' : 'open',
      cover: `<p>Open it where nobody else can see your screen.</p>
              <button type="button" class="btn btn-primary" data-open>Tear open</button>`,
      label: labelHtml(draw.recipient, group),
    })}
    ${hint ? `<p class="ship-hint" ${sealed ? 'hidden' : ''}>${esc(hint)}</p>` : ''}`;
}

// ---- The reveal ----------------------------------------------------------------

function loopsHtml(loops, myName = '') {
  return loops
    .map(
      (loop) => `
      <ol class="loop">
        ${loop
          .map((giver, i) => {
            const to = loop[(i + 1) % loop.length];
            const mine = giver === myName || to === myName;
            return `<li${mine ? ' class="loop-you"' : ''}><strong>${esc(giver)}</strong> gave to <strong>${esc(to)}</strong></li>`;
          })
          .join('')}
      </ol>`,
    )
    .join('');
}

function revealHtml(reveal, myName) {
  return `
    <section class="panel reveal" aria-labelledby="reveal-title">
      <h2 id="reveal-title">Your Santa was</h2>
      <p class="reveal-name">${esc(reveal.santa || 'someone who has since left')}</p>
      ${
        reveal.guess
          ? `<p class="guess-result ${reveal.guess.right ? 'guess-right' : ''}">${
              reveal.guess.right ? `You guessed ${esc(reveal.guess.name)}. Spot on!` : `You guessed ${esc(reveal.guess.name)}. Not this time.`
            }</p>`
          : ''
      }
      ${guessTallyHtml(reveal.guesses)}
      <div class="wrapped">
        <canvas class="wrapped-card" width="1080" height="1350" role="img" aria-label="Your Santa Wrapped card: who your Santa was and how the exchange went"></canvas>
        <div class="wrapped-side">
          <h3>Your Santa Wrapped</h3>
          <p class="panel-intro">A card of your exchange to share with the group chat.</p>
          <div class="btn-row">
            <button type="button" class="btn btn-primary" data-wrapped="share">Share my card</button>
            <button type="button" class="btn btn-quiet" data-wrapped="save">Save picture</button>
          </div>
        </div>
      </div>
      <h3>Who gave to whom</h3>
      ${loopsHtml(reveal.loops, myName)}
    </section>`;
}

function wrappedCard(data) {
  return {
    group: data.group.name,
    me: data.me.name,
    santa: data.reveal.santa,
    gaveTo: data.draw?.recipient.name || '',
    guess: data.reveal.guess,
    people: data.people.length,
    arrived: data.reveal.gifts?.arrived ?? 0,
    guessedRight: data.reveal.guesses?.right ?? 0,
  };
}

function wireWrapped(root, data) {
  const canvas = root.querySelector('.wrapped-card');
  if (!canvas) return;
  const card = wrappedCard(data);
  drawWrapped(canvas, card);
  const fileName = `santa-wrapped-${data.group.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'card'}.png`;
  const save = (blob) => {
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement('a'), { href: url, download: fileName });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast('Card saved.');
  };
  root.querySelectorAll('[data-wrapped]').forEach((button) =>
    button.addEventListener('click', async () => {
      const blob = await wrappedBlob(card);
      if (!blob) return toast("Couldn't make the picture. Try again.");
      const file = new File([blob], fileName, { type: 'image/png' });
      if (button.dataset.wrapped === 'share' && navigator.canShare?.({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: `${data.group.name}: my Secret Santa` });
        } catch {
          /* closed the share sheet */
        }
        return;
      }
      save(blob);
    }),
  );
}

function guessTallyHtml(g) {
  if (!g || !g.made) return '';
  return `<p class="hint guess-tally">${g.right} of ${g.made} ${g.made === 1 ? 'person' : 'people'} who guessed got their Santa right.</p>`;
}

// ---- Guess your Santa ------------------------------------------------------------

function guessHtml(data) {
  const others = data.people.filter((n) => n !== data.me.name);
  return `
    <section class="panel guess" aria-labelledby="guess-title">
      <h2 id="guess-title">Guess your Santa</h2>
      <p class="panel-intro">Think you know who drew you? Lock in a guess. Nobody sees it until the Santas are revealed, and then everyone finds out who got it right.</p>
      ${data.guess ? `<p class="guess-locked">Your guess: <strong>${esc(data.guess)}</strong></p>` : ''}
      <form class="guess-form" novalidate>
        <div class="field">
          <label for="gs-name">${data.guess ? 'Change your guess' : 'My Santa is…'}</label>
          <select id="gs-name" name="name">
            <option value="">Choose someone</option>
            ${others.map((n) => `<option ${n === data.guess ? 'selected' : ''}>${esc(n)}</option>`).join('')}
          </select>
        </div>
        <p class="form-error" role="alert"></p>
        <div class="btn-row"><button class="btn" type="submit">${data.guess ? 'Change my guess' : 'Lock in my guess'}</button></div>
      </form>
    </section>`;
}

function wireGuess(root, token, after) {
  const form = root.querySelector('.guess-form');
  if (!form) return;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = form.querySelector('.form-error');
    error.textContent = '';
    const name = String(new FormData(form).get('name') || '');
    if (!name) {
      error.textContent = 'Choose who you think drew you.';
      return;
    }
    await busy(form.querySelector('[type=submit]'), 'Saving…', async () => {
      try {
        await api('/me/guess', { method: 'PUT', token, body: { name } });
        toast(`Guess locked in: ${name}.`);
        after(name);
      } catch (err) {
        error.textContent = err.message;
      }
    });
  });
}

// ---- Gift ideas ----------------------------------------------------------------

const IDEA_SOURCE = {
  bedrock: 'Suggested by Amazon Nova on Amazon Bedrock. Check prices before you buy.',
  wishlist: 'Quick ideas from their wishlist.',
};

function ideaListHtml(ideas) {
  if (!ideas.list.length) return '';
  return `
    <ol class="idea-list">
      ${ideas.list
        .map(
          (i) => `<li>
            <div class="idea-head"><strong>${esc(i.title)}</strong>${i.price ? `<span class="idea-price">${esc(i.price)}</span>` : ''}</div>
            ${i.why ? `<p>${esc(i.why)}</p>` : ''}
          </li>`,
        )
        .join('')}
    </ol>
    <p class="hint idea-source">${esc(IDEA_SOURCE[ideas.source] || '')}</p>`;
}

function ideasHtml(data, group, sealed) {
  const name = data.draw.recipient.name;
  const ideas = data.draw.ideas;
  const again = ideas.list.length > 0;
  return `
    <section class="panel ideas" aria-labelledby="ideas-title" data-needs-open ${sealed ? 'hidden' : ''}>
      <h2 id="ideas-title">Gift ideas</h2>
      <p class="panel-intro">Stuck on what to get ${esc(name)}? Get ideas under ${esc(money(group.budget, group.currency))} from their wishlist and anything you know about them. Their name and delivery note are never sent.</p>
      <form class="ideas-form" novalidate>
        <div class="field">
          <label for="i-hint">What you know about them</label>
          <textarea id="i-hint" name="hint" maxlength="300" placeholder="Optional. Loves chess, drinks filter coffee, just moved to a new flat">${esc(ideas.hint)}</textarea>
        </div>
        <p class="form-error" role="alert"></p>
        <div class="btn-row">
          <button class="btn btn-primary" type="submit" ${ideas.left ? '' : 'disabled'}>${again ? 'Suggest different ideas' : 'Suggest gift ideas'}</button>
          <span class="hint ideas-left">${ideas.left ? `${ideas.left} ${ideas.left === 1 ? 'round' : 'rounds'} left` : 'No rounds left'}</span>
        </div>
      </form>
      <div data-idea-list aria-live="polite">${ideaListHtml(ideas)}</div>
    </section>`;
}

function wireIdeas(root, token, onIdeas) {
  const form = root.querySelector('.ideas-form');
  if (!form) return;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = form.querySelector('.form-error');
    error.textContent = '';
    const hint = String(new FormData(form).get('hint') || '');
    await busy(form.querySelector('[type=submit]'), 'Thinking…', async () => {
      try {
        const ideas = await api('/me/ideas', { method: 'POST', token, body: { hint } });
        onIdeas(ideas);
      } catch (err) {
        error.textContent = err.message;
      }
    });
  });
}

// ---- Gift tracking -----------------------------------------------------------

const dayOf = (ms) => longDay(new Date(ms));

function outgoingHtml(data) {
  const name = data.draw.recipient.name;
  const gift = data.draw.gift;
  if (gift.sent) {
    const via = gift.courier ? ` with ${esc(gift.courier)}` : '';
    return `
      <p class="gift-status"><strong>Sent${via} on ${esc(dayOf(gift.sentAt))}.</strong></p>
      <p class="${gift.arrived ? 'gift-arrived' : 'gift-waiting'}">${
        gift.arrived ? `${esc(name)} says it arrived.` : `${esc(name)} hasn't marked it as arrived yet.`
      }</p>
      <div class="btn-row"><button type="button" class="link-btn" data-gift="unsend">I haven't sent it yet</button></div>`;
  }
  return `
    <p class="panel-intro">When it's on its way, mark it sent so ${esc(name)} knows to look out for it.</p>
    <form class="gift-form" novalidate>
      <div class="field-pair">
        <div class="field">
          <label for="g-courier">Courier</label>
          <input id="g-courier" name="courier" type="text" maxlength="40" placeholder="Optional">
        </div>
        <div class="field">
          <label for="g-tracking">Tracking number</label>
          <input id="g-tracking" name="tracking" type="text" maxlength="60" placeholder="Optional" aria-describedby="g-tracking-hint">
        </div>
      </div>
      <p class="hint" id="g-tracking-hint">${esc(name)} sees both. Tracking pages can show the city a parcel came from, so leave the number out if that would give you away.</p>
      <p class="form-error" role="alert"></p>
      <div class="btn-row"><button class="btn btn-primary" type="submit">Mark as sent</button></div>
    </form>`;
}

function incomingHtml(gift) {
  if (gift.arrived) {
    return `
      <p class="gift-arrived">You marked it as arrived on ${esc(dayOf(gift.arrivedAt))}. Your Santa can see that.</p>
      <div class="btn-row"><button type="button" class="link-btn" data-gift="unarrive">It hasn't arrived</button></div>`;
  }
  if (gift.sent) {
    const via = gift.courier ? ` with ${esc(gift.courier)}` : '';
    return `
      <p class="gift-status"><strong>Your Santa sent it${via} on ${esc(dayOf(gift.sentAt))}.</strong></p>
      ${
        gift.tracking
          ? `<div class="copy-row">
               <input type="text" readonly value="${esc(gift.tracking)}" aria-label="Tracking number">
               <button type="button" class="btn" data-copy="${esc(gift.tracking)}" data-copy-msg="Tracking number copied.">Copy</button>
             </div>`
          : ''
      }
      <div class="btn-row"><button type="button" class="btn btn-primary" data-gift="arrive">It arrived</button></div>`;
  }
  return `
    <p class="gift-waiting">Your Santa hasn't marked your gift as sent yet. If it turns up anyway, let them know.</p>
    <div class="btn-row"><button type="button" class="btn" data-gift="arrive">It arrived</button></div>`;
}

function giftHtml(data, sealed) {
  return `
    <section class="panel gifts" aria-labelledby="gifts-title">
      <h2 id="gifts-title">Gifts</h2>
      <div class="gift-block" data-needs-open ${sealed ? 'hidden' : ''}>
        <h3>Your gift for ${esc(data.draw.recipient.name)}</h3>
        <div data-gift-out>${outgoingHtml(data)}</div>
      </div>
      ${
        data.incoming
          ? `<div class="gift-block">
               <h3>Your gift</h3>
               <div data-gift-in>${incomingHtml(data.incoming)}</div>
             </div>`
          : ''
      }
    </section>`;
}

function wireGift(root, token, afterChange) {
  const send = async (button, path, body, label, message) => {
    await busy(button, label, async () => {
      try {
        await api(path, { method: 'PUT', token, body });
        toast(message);
        await afterChange();
      } catch (err) {
        toast(err.message);
      }
    });
  };
  root.querySelector('.gift-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const error = form.querySelector('.form-error');
    error.textContent = '';
    await busy(form.querySelector('[type=submit]'), 'Saving…', async () => {
      try {
        await api('/me/gift', {
          method: 'PUT',
          token,
          body: { courier: String(values.get('courier') || ''), tracking: String(values.get('tracking') || '') },
        });
        document.activeElement?.blur();
        toast('Marked as sent.');
        await afterChange();
      } catch (err) {
        error.textContent = err.message;
      }
    });
  });
  root.querySelectorAll('[data-gift]').forEach((button) => {
    button.addEventListener('click', () => {
      const action = button.dataset.gift;
      if (action === 'unsend') send(button, '/me/gift', { sent: false }, 'Saving…', 'Marked as not sent.');
      if (action === 'arrive') send(button, '/me/arrived', {}, 'Saving…', 'Marked as arrived. Your Santa will see it.');
      if (action === 'unarrive') send(button, '/me/arrived', { arrived: false }, 'Saving…', 'Marked as not arrived.');
    });
  });
}

// ---- Anonymous questions -----------------------------------------------------

const SUGGESTED_QUESTIONS = [
  'What size do you wear?',
  "Anything you can't eat or are allergic to?",
  "What's something you've wanted for ages?",
  'Useful or fun: which would you rather get?',
];

function threadHtml(messages, { them, empty }) {
  if (!messages.length) return `<p class="thread-empty">${esc(empty)}</p>`;
  return `<ol class="thread">${messages
    .map(
      (m) => `
      <li class="msg${m.mine ? ' msg-mine' : ''}">
        <span class="msg-who">${esc(m.mine ? 'You' : them)}</span>
        <p>${esc(m.text)}</p>
      </li>`,
    )
    .join('')}</ol>`;
}

const recipientThread = (data) =>
  threadHtml(data.chat.withRecipient, {
    them: data.draw.recipient.name,
    empty: `${data.draw.recipient.name} sees your questions as coming from "your Santa", never from you.`,
  });

const santaThread = (data) =>
  threadHtml(data.chat.withSanta, {
    them: 'Your Santa',
    empty: "Your Santa hasn't asked anything yet. You can write to them too, say if you've moved flats.",
  });

function chatHtml(data, sealed) {
  const name = data.draw.recipient.name;
  return `
    <section class="panel chat" aria-labelledby="chat-title">
      <h2 id="chat-title">Questions</h2>
      <p class="panel-intro">Ask without giving yourself away. Only the two people in a conversation can read it. The organizer can't.</p>

      <div class="chat-block" data-needs-open ${sealed ? 'hidden' : ''}>
        <h3>Ask ${esc(name)}</h3>
        <div data-thread="recipient">${recipientThread(data)}</div>
        <form class="chat-form" data-to="recipient" novalidate>
          <div class="chips" role="group" aria-label="Question ideas">
            ${SUGGESTED_QUESTIONS.map((q) => `<button type="button" class="chip" data-suggest="${esc(q)}">${esc(q)}</button>`).join('')}
          </div>
          <label class="visually-hidden" for="ask-recipient">Your question for ${esc(name)}</label>
          <textarea id="ask-recipient" name="text" maxlength="500" placeholder="Ask ${esc(name)} something"></textarea>
          <p class="form-error" role="alert"></p>
          <div class="btn-row"><button class="btn btn-primary" type="submit">Ask anonymously</button></div>
        </form>
      </div>

      <div class="chat-block">
        <h3>Your Santa</h3>
        <div data-thread="santa">${santaThread(data)}</div>
        <form class="chat-form" data-to="santa" novalidate>
          <label class="visually-hidden" for="ask-santa">Your message to your Santa</label>
          <textarea id="ask-santa" name="text" maxlength="500" placeholder="Reply to your Santa"></textarea>
          <p class="form-error" role="alert"></p>
          <div class="btn-row"><button class="btn" type="submit">Send to my Santa</button></div>
        </form>
      </div>
    </section>`;
}

function wireChat(root, token, afterSend) {
  root.querySelectorAll('[data-suggest]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const area = chip.closest('form').querySelector('textarea');
      area.value = chip.dataset.suggest;
      area.focus();
    });
  });
  root.querySelectorAll('.chat-form').forEach((form) => {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const error = form.querySelector('.form-error');
      error.textContent = '';
      const area = form.querySelector('textarea');
      await busy(form.querySelector('[type=submit]'), 'Sending…', async () => {
        try {
          await api('/me/messages', { method: 'POST', token, body: { to: form.dataset.to, text: area.value } });
          area.value = '';
          area.blur();
          toast(form.dataset.to === 'recipient' ? "Sent. They won't know it was you." : 'Sent to your Santa.');
          await afterSend();
        } catch (err) {
          error.textContent = err.message;
        }
      });
    });
  });
}

async function renderMe(token, { quiet = false } = {}) {
  const ticket = begin();
  if (!quiet) show('<p class="loading">Loading…</p>');
  let data;
  try {
    data = await api('/me', { token });
  } catch (err) {
    if (isCurrent(ticket)) showProblem(err);
    return;
  }
  if (!isCurrent(ticket)) return;

  const { group, me } = data;
  const groupId = token.split('.')[0];
  saved.put(groupId, { groupName: group.name, me: token, myName: me.name });
  const justJoined = flash.take('santa.joined');
  const link = `${location.origin}/#/me/${token}`;

  show(`
    <header class="page-head">
      <h1>${esc(group.name)}</h1>
      ${factsHtml(group)}
      <div class="btn-row head-actions">
        <button type="button" class="btn btn-quiet btn-small" id="add-calendar">Add swap day to my calendar</button>
      </div>
    </header>

    ${
      justJoined
        ? `<section class="callout">
             <h2>You're in, ${esc(me.name)}</h2>
             <p>This page is your private link. It's saved on this device, but copy it somewhere safe in case you switch phones.</p>
             <div class="btn-row">
               <button type="button" class="btn" data-copy="${esc(link)}" data-copy-msg="Private link copied.">Copy my private link</button>
               ${sendToSelfHtml(link, group.name)}
             </div>
           </section>`
        : ''
    }

    ${data.reveal ? revealHtml(data.reveal, me.name) : ''}

    <section class="draw-area" aria-label="Your draw">${drawAreaHtml(data)}</section>

    <div id="ideas-slot">${data.draw && !data.reveal ? ideasHtml(data, group, !me.opened || data.draw.updated) : ''}</div>

    <div id="gift-slot">${data.draw ? giftHtml(data, !me.opened || data.draw.updated) : ''}</div>

    <div id="chat-slot">${data.draw ? chatHtml(data, !me.opened || data.draw.updated) : ''}</div>

    <div id="guess-slot"></div>

    <section class="panel">
      <h2>Your wishlist</h2>
      <p class="panel-intro">Only the person who draws you sees this. Change it any time.</p>
      <form id="me-form" novalidate>
        <div class="field">
          <label for="m-city">Your city</label>
          <input id="m-city" name="city" type="text" maxlength="40" autocomplete="address-level2" value="${esc(me.city)}">
        </div>
        <div class="field">
          <label for="m-wish">Wishlist</label>
          <textarea id="m-wish" name="wishlist" maxlength="1000">${esc(me.wishlist)}</textarea>
        </div>
        <div class="field">
          <label for="m-notes">Note for your Santa</label>
          <p class="hint" id="m-notes-hint">An address for a courier, or where to leave the gift.</p>
          <textarea id="m-notes" name="notes" maxlength="500" aria-describedby="m-notes-hint">${esc(me.notes)}</textarea>
        </div>
        <p class="form-error" role="alert"></p>
        <div class="btn-row"><button class="btn btn-primary" type="submit">Save wishlist</button></div>
      </form>
    </section>

    ${
      justJoined
        ? ''
        : `<section class="panel">
             <h2>Your private link</h2>
             <p class="panel-intro">Anyone with this link can see who you're buying for, so keep it to yourself.</p>
             <div class="copy-row">
               <input type="text" readonly value="${esc(link)}" aria-label="Your private link">
               <button type="button" class="btn" data-copy="${esc(link)}" data-copy-msg="Private link copied.">Copy</button>
             </div>
             <div class="btn-row">${sendToSelfHtml(link, group.name)}</div>
           </section>`
    }`);

  app.querySelector('#add-calendar').addEventListener('click', () => {
    const shipBy = current.draw ? shipByIso(current.me, current.draw.recipient, group.exchangeDate) : null;
    downloadCalendar(group, groupId, shipBy);
    toast(shipBy ? 'Calendar file saved, with a reminder to post your gift.' : 'Calendar file saved.');
  });

  wireCopy();

  // The first time someone sees their Santa, the snow celebrates with them.
  if (data.reveal && !sessionStorage.getItem(`santa.celebrated.${groupId}`)) {
    sessionStorage.setItem(`santa.celebrated.${groupId}`, '1');
    setTimeout(() => snowBurst(app.querySelector('.reveal-name')), 250);
  }
  if (data.reveal) wireWrapped(app, data);

  const area = app.querySelector('.draw-area');
  const chatSlot = app.querySelector('#chat-slot');
  const giftSlot = app.querySelector('#gift-slot');
  const ideasSlot = app.querySelector('#ideas-slot');
  const mountIdeas = (d) => {
    ideasSlot.innerHTML = d.draw && !d.reveal ? ideasHtml(d, group, !d.me.opened || d.draw.updated) : '';
    wireIdeas(ideasSlot, token, (ideas) => {
      current = { ...current, draw: { ...current.draw, ideas } };
      mountIdeas({ ...current, me: { ...current.me, opened: true }, draw: { ...current.draw, updated: false } });
      ideasSlot.querySelector('.idea-list')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  };
  const wireArea = () =>
    wireEnvelope(area, async () => {
      area.querySelector('.ship-hint')?.removeAttribute('hidden');
      area.querySelector('.banner')?.remove();
      app.querySelectorAll('[data-needs-open]').forEach((el) => el.removeAttribute('hidden'));
      try {
        await api('/me/opened', { method: 'POST', token });
      } catch {
        /* the envelope still opens; the organizer's count just lags */
      }
    });
  wireArea();

  const form = app.querySelector('#me-form');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = form.querySelector('.form-error');
    error.textContent = '';
    const values = new FormData(form);
    const body = Object.fromEntries(['city', 'wishlist', 'notes'].map((k) => [k, String(values.get(k) || '')]));
    await busy(form.querySelector('[type=submit]'), 'Saving…', async () => {
      try {
        await api('/me', { method: 'PUT', token, body });
        toast('Wishlist saved.');
      } catch (err) {
        error.textContent = err.message;
      }
    });
  });

  const mountChat = (d) => {
    chatSlot.innerHTML = d.draw ? chatHtml(d, !d.me.opened || d.draw.updated) : '';
    wireChat(chatSlot, token, poll);
  };
  const mountGift = (d) => {
    giftSlot.innerHTML = d.draw ? giftHtml(d, !d.me.opened || d.draw.updated) : '';
    wireGift(giftSlot, token, poll);
    wireCopy(giftSlot);
    rendered = { out: JSON.stringify(d.draw?.gift), in: JSON.stringify(d.incoming) };
  };
  // Redraw one half of the Gifts panel when it changed, unless someone is
  // typing in it (it catches up on the next check).
  let rendered = { out: JSON.stringify(data.draw?.gift), in: JSON.stringify(data.incoming) };
  const refreshGiftPart = (key, selector, state, html) => {
    const box = giftSlot.querySelector(selector);
    const json = JSON.stringify(state);
    if (!box || rendered[key] === json) return;
    if (box.contains(document.activeElement) && document.activeElement.matches('input:not([readonly]), textarea')) return;
    box.innerHTML = html;
    wireGift(box, token, poll);
    wireCopy(box);
    rendered[key] = json;
  };

  // Check every few seconds: swap in the envelope when names are drawn (or
  // the draw changes), and pick up new questions and replies. Only the parts
  // that changed are redrawn, so a half-typed wishlist or message survives.
  let current = data;
  mountIdeas(data);
  const guessSlot = app.querySelector('#guess-slot');
  const mountGuess = (d) => {
    const show = d.group.status === 'drawn' && !d.reveal && d.people.length > 2;
    guessSlot.innerHTML = show ? guessHtml(d) : '';
    wireGuess(guessSlot, token, (name) => {
      current = { ...current, guess: name };
      mountGuess(current);
    });
  };
  mountGuess(data);
  async function poll() {
    let fresh;
    try {
      fresh = await api('/me', { token });
    } catch (err) {
      if (err.status === 401 || err.status === 410) {
        stopPolling();
        if (isCurrent(ticket)) showProblem(err);
      }
      return;
    }
    if (!isCurrent(ticket)) return;
    const before = current;
    current = fresh;

    if (fresh.reveal && !before.reveal) {
      toast('The Santas are revealed.');
      renderMe(token, { quiet: true });
      return;
    }

    if (!fresh.draw) {
      if (before.draw || fresh.people.length !== before.people.length) {
        area.innerHTML = drawAreaHtml(fresh);
        chatSlot.innerHTML = '';
        giftSlot.innerHTML = '';
        ideasSlot.innerHTML = '';
        guessSlot.innerHTML = '';
      }
      return;
    }
    const drawChanged =
      !before.draw ||
      before.draw.recipient.name !== fresh.draw.recipient.name ||
      (fresh.draw.updated && !before.draw.updated);
    if (drawChanged) {
      area.innerHTML = drawAreaHtml(fresh);
      wireArea();
      mountChat(fresh);
      mountGift(fresh);
      mountIdeas(fresh);
      mountGuess(fresh);
      toast(before.draw ? 'Your draw changed. Open your envelope again.' : 'Names are drawn. Your envelope is here.');
      return;
    }

    const fromThem = (thread) => thread.filter((m) => !m.mine).length;
    if (fromThem(fresh.chat.withSanta) > fromThem(before.chat.withSanta)) toast('New message from your Santa.');
    if (fromThem(fresh.chat.withRecipient) > fromThem(before.chat.withRecipient)) {
      toast(`${fresh.draw.recipient.name} replied.`);
    }
    const recipientBox = chatSlot.querySelector('[data-thread="recipient"]');
    const santaBox = chatSlot.querySelector('[data-thread="santa"]');
    if (recipientBox && JSON.stringify(before.chat.withRecipient) !== JSON.stringify(fresh.chat.withRecipient)) {
      recipientBox.innerHTML = recipientThread(fresh);
    }
    if (santaBox && JSON.stringify(before.chat.withSanta) !== JSON.stringify(fresh.chat.withSanta)) {
      santaBox.innerHTML = santaThread(fresh);
    }

    if (fresh.incoming?.sent && !before.incoming?.sent) toast('Your Santa sent your gift.');
    if (fresh.draw.gift.arrived && !before.draw.gift.arrived) toast(`${fresh.draw.recipient.name} says your gift arrived.`);
    refreshGiftPart('out', '[data-gift-out]', fresh.draw.gift, outgoingHtml(fresh));
    refreshGiftPart('in', '[data-gift-in]', fresh.incoming, fresh.incoming ? incomingHtml(fresh.incoming) : '');
  }

  wireChat(chatSlot, token, poll);
  wireGift(giftSlot, token, poll);
  startPolling(poll);
}

// ---- Organizer page --------------------------------------------------------

function removalMessage(name, method) {
  const messages = {
    repaired: `${name} removed. The envelopes that needed a new name were updated privately.`,
    redraw: `${name} removed. The rules left no small fix, so names were redrawn.`,
    reset: `${name} removed. Fewer than 3 people are left, so the draw was cancelled.`,
  };
  return messages[method] || `${name} removed.`;
}

async function renderAdmin(token, { quiet = false } = {}) {
  const ticket = begin();
  if (!quiet) show('<p class="loading">Loading…</p>');
  let data;
  try {
    data = await api('/admin', { token });
  } catch (err) {
    if (isCurrent(ticket)) showProblem(err);
    return;
  }
  if (!isCurrent(ticket)) return;

  const { group, people, rules } = data;
  saved.put(group.groupId, { groupName: group.name, admin: token });
  const justCreated = flash.take('santa.created');
  const mine = saved.all()[group.groupId];
  const invite = `${location.origin}/#/join/${group.groupId}/${group.joinCode}`;
  const adminLink = `${location.origin}/#/admin/${token}`;
  const drawn = group.status === 'drawn';
  const revealed = Boolean(data.reveal);
  const opened = people.filter((p) => p.opened).length;
  const nameOf = (id) => people.find((p) => p.id === id)?.name || 'Someone';
  const shareText = `Join our Secret Santa, "${group.name}". Budget ${money(group.budget, group.currency)}, gifts on ${formatDay(group.exchangeDate)}. Add yourself and your wishlist here: ${invite}`;
  const options = (selected) =>
    people
      .map((p, i) => `<option value="${esc(p.id)}" ${i === selected ? 'selected' : ''}>${esc(p.name)}</option>`)
      .join('');

  show(`
    <header class="page-head">
      <h1>${esc(group.name)}</h1>
      <p class="page-sub">Your organizer page. You can run the group from here, but you'll never see who drew whom.</p>
      ${factsHtml(group)}
    </header>

    ${
      justCreated
        ? `<section class="callout">
             <h2>Save this page first</h2>
             <p>This organizer link is the only way back here. Copy it somewhere safe, like a note to yourself.</p>
             <button type="button" class="btn" data-copy="${esc(adminLink)}" data-copy-msg="Organizer link copied.">Copy organizer link</button>
           </section>`
        : ''
    }

    <section class="panel">
      <h2>Invite friends</h2>
      <p class="panel-intro">Send this link to everyone taking part.${mine?.me ? '' : " If you're playing too, join with it yourself."}</p>
      <div class="copy-row">
        <input type="text" readonly value="${esc(invite)}" aria-label="Invite link">
        <button type="button" class="btn" data-copy="${esc(invite)}" data-copy-msg="Invite link copied.">Copy</button>
      </div>
      <div class="btn-row">
        <a class="btn btn-quiet" href="https://wa.me/?text=${encodeURIComponent(shareText)}" target="_blank" rel="noopener noreferrer">Share on WhatsApp</a>
        ${
          mine?.me
            ? `<a class="btn btn-quiet" href="#/me/${esc(mine.me)}">Open my envelope</a>`
            : `<a class="btn btn-quiet" href="#/join/${esc(group.groupId)}/${esc(group.joinCode)}">Join as a participant</a>`
        }
      </div>
    </section>

    <section class="panel">
      <h2>People <span class="count">${people.length}</span></h2>
      ${
        people.length
          ? `<ul class="people">
              ${people
                .map(
                  (p) => `
                <li>
                  <span class="person-name">${esc(p.name)}${p.city ? `<span class="person-city">${esc(p.city)}</span>` : ''}</span>
                  <span class="person-flags">
                    <span class="pill ${p.hasWishlist ? 'pill-done' : ''}">${p.hasWishlist ? 'Wishlist added' : 'No wishlist yet'}</span>
                    ${drawn ? `<span class="pill ${p.opened ? 'pill-done' : ''}">${p.opened ? 'Opened envelope' : 'Not opened yet'}</span>` : ''}
                  </span>
                  ${revealed ? '' : `<button type="button" class="link-btn" data-remove="${esc(p.id)}" data-name="${esc(p.name)}" aria-label="Remove ${esc(p.name)}">Remove</button>`}
                </li>`,
                )
                .join('')}
            </ul>`
          : `<p class="empty-state">Nobody has joined yet. Share the invite link, and people show up here as they join.</p>`
      }
    </section>

    <section class="panel">
      <h2>Keep people apart</h2>
      <p class="panel-intro">Stop couples, siblings or flatmates from drawing each other.</p>
      ${
        revealed
          ? ''
          : people.length >= 2
          ? `<form id="rule-form" class="rule-form" novalidate>
               <label class="visually-hidden" for="r-a">First person</label>
               <select id="r-a" name="a">${options(0)}</select>
               <span class="rule-and">and</span>
               <label class="visually-hidden" for="r-b">Second person</label>
               <select id="r-b" name="b">${options(1)}</select>
               <button class="btn" type="submit">Keep apart</button>
             </form>
             <p class="form-error" id="rule-error" role="alert"></p>`
          : `<p class="empty-state">You can add rules once two people have joined.</p>`
      }
      ${
        rules.length
          ? `<ul class="rules">
              ${rules
                .map(
                  ([a, b]) => `
                <li>
                  <span>${esc(nameOf(a))} and ${esc(nameOf(b))} won't draw each other</span>
                  ${revealed ? '' : `<button type="button" class="link-btn" data-unrule="${esc(a)}|${esc(b)}">Remove rule</button>`}
                </li>`,
                )
                .join('')}
            </ul>`
          : ''
      }
    </section>

    <section class="panel">
      ${
        revealed
          ? `<h2>Santas revealed</h2>
             <p class="panel-intro">Everyone can now see who drew them. The group is closed, so nothing about the draw can change.</p>
             ${group.gifts ? `<p class="gift-totals">${group.gifts.sent} of ${people.length} ${people.length === 1 ? 'gift' : 'gifts'} sent, ${group.gifts.arrived} arrived.</p>` : ''}
             ${guessTallyHtml(data.reveal.guesses)}
             <h3 class="loop-title">Who gave to whom</h3>
             ${loopsHtml(data.reveal.loops)}
             <div class="next-year">
               <h3>Do it again next year</h3>
               <p class="panel-intro">Start a new group with the same budget and swap day a year on. When you draw names, nobody gets the person they had this year.</p>
               <p class="form-error" id="next-error" role="alert"></p>
               <div class="btn-row"><button type="button" class="btn btn-primary" id="next-year">Start next year's group</button></div>
             </div>`
          : drawn
          ? `<h2>Names are drawn</h2>
             <p class="panel-intro">${opened} of ${people.length} ${people.length === 1 ? 'person has' : 'people have'} opened their envelope.</p>
             <progress max="${Math.max(people.length, 1)}" value="${opened}" aria-label="Envelopes opened">${opened} of ${people.length}</progress>
             ${
               group.gifts
                 ? `<p class="gift-totals">${group.gifts.sent} of ${people.length} ${people.length === 1 ? 'gift' : 'gifts'} sent, ${group.gifts.arrived} arrived.</p>
                    <progress max="${Math.max(people.length, 1)}" value="${group.gifts.sent}" aria-label="Gifts sent">${group.gifts.sent} of ${people.length}</progress>
                    <p class="hint">You see totals only, so you can nudge the group without learning who's buying for whom.</p>`
                 : ''
             }
             <p class="hint">Late joiners are slotted in by changing just one person's envelope. If someone drops out, remove them above: at most two envelopes change, and nobody is told whose.</p>
             <div class="btn-row">
               <button type="button" class="btn" id="reveal">Reveal the Santas</button>
               <button type="button" class="btn btn-quiet" id="redraw">Redraw everyone</button>
             </div>
             <p class="hint">Reveal on swap day, once gifts are opened. Everyone then sees who drew them.</p>`
          : `<h2>Draw names</h2>
             <p class="panel-intro">When everyone has joined, draw names. Each person opens their own envelope to see who they're buying for. You won't see the pairs, and neither will anyone else.</p>
             ${
               group.lastYear
                 ? `<p class="last-year">This group remembers last year. Anyone who rejoins with the same name won't draw the person they had last time.</p>`
                 : ''
             }
             <p class="form-error" id="draw-error" role="alert"></p>
             <div class="btn-row">
               <button type="button" class="btn btn-primary" id="draw" ${people.length < 3 ? 'disabled' : ''}>
                 ${people.length < 3 ? 'Draw names (needs 3 people)' : `Draw names for ${people.length} people`}
               </button>
             </div>`
      }
    </section>

    ${
      justCreated
        ? ''
        : `<section class="panel">
             <h2>Your organizer link</h2>
             <p class="panel-intro">Keep this to yourself. Anyone with it can manage the group.</p>
             <div class="copy-row">
               <input type="text" readonly value="${esc(adminLink)}" aria-label="Organizer link">
               <button type="button" class="btn" data-copy="${esc(adminLink)}" data-copy-msg="Organizer link copied.">Copy</button>
             </div>
           </section>`
    }`);

  wireCopy();
  const refresh = () => renderAdmin(token, { quiet: true });

  app.querySelectorAll('[data-remove]').forEach((button) => {
    button.addEventListener('click', async () => {
      const name = button.dataset.name;
      const ok = await confirmAction({
        title: `Remove ${name}?`,
        body: drawn
          ? `Their private link stops working. The person who drew ${name} gets a new name, at most one other envelope changes, and nobody is told whose.`
          : `Their private link stops working and they come off the list.`,
        action: `Remove ${name}`,
      });
      if (!ok) return;
      try {
        const res = await api(`/admin/people/${encodeURIComponent(button.dataset.remove)}/remove`, {
          method: 'POST',
          token,
          body: {},
        });
        toast(removalMessage(name, res.method));
        refresh();
      } catch (err) {
        toast(err.message);
      }
    });
  });

  const ruleForm = app.querySelector('#rule-form');
  ruleForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const error = app.querySelector('#rule-error');
    error.textContent = '';
    const a = ruleForm.elements.a.value;
    const b = ruleForm.elements.b.value;
    if (a === b) {
      error.textContent = 'Pick two different people.';
      return;
    }
    await busy(ruleForm.querySelector('[type=submit]'), 'Saving…', async () => {
      try {
        await api('/admin/rules', { method: 'POST', token, body: { a, b } });
        toast(
          drawn
            ? `${nameOf(a)} and ${nameOf(b)} won't draw each other. Any envelope that broke the rule was updated privately.`
            : `${nameOf(a)} and ${nameOf(b)} won't draw each other.`,
        );
        refresh();
      } catch (err) {
        error.textContent = err.message;
      }
    });
  });

  app.querySelectorAll('[data-unrule]').forEach((button) => {
    button.addEventListener('click', async () => {
      const [a, b] = button.dataset.unrule.split('|');
      try {
        await api('/admin/rules/delete', { method: 'POST', token, body: { a, b } });
        toast('Rule removed.');
        refresh();
      } catch (err) {
        toast(err.message);
      }
    });
  });

  const drawButton = app.querySelector('#draw');
  drawButton?.addEventListener('click', () =>
    busy(drawButton, 'Drawing…', async () => {
      const error = app.querySelector('#draw-error');
      error.textContent = '';
      try {
        const res = await api('/admin/draw', { method: 'POST', token, body: {} });
        toast(
          res.repeats
            ? "Names drawn. With this few people, someone has the same person as last year."
            : 'Names drawn. Everyone can open their envelope now.',
        );
        refresh();
      } catch (err) {
        error.textContent = err.message;
      }
    }),
  );

  app.querySelector('#reveal')?.addEventListener('click', async () => {
    const ok = await confirmAction({
      title: 'Reveal every Santa?',
      body: "Everyone will see who drew them, and who gave to whom across the group. This can't be undone, and the group closes: no more joins, removals, rules or redraws.",
      action: 'Reveal Santas',
    });
    if (!ok) return;
    try {
      await api('/admin/reveal', { method: 'POST', token });
      toast('Santas revealed.');
      refresh();
    } catch (err) {
      toast(err.message);
    }
  });

  app.querySelector('#redraw')?.addEventListener('click', async () => {
    const ok = await confirmAction({
      title: 'Redraw everyone?',
      body: `Every envelope changes, including the ${opened} already opened. Those people will see a note that their draw changed.`,
      action: 'Redraw names',
    });
    if (!ok) return;
    try {
      await api('/admin/draw', { method: 'POST', token, body: { redraw: true } });
      toast('Names redrawn.');
      refresh();
    } catch (err) {
      toast(err.message);
    }
  });

  const nextButton = app.querySelector('#next-year');
  nextButton?.addEventListener('click', () =>
    busy(nextButton, 'Starting…', async () => {
      try {
        const res = await api('/admin/next', { method: 'POST', token, body: {} });
        saved.put(res.groupId, { groupName: res.name, admin: res.adminToken });
        flash.set('santa.created');
        location.hash = `#/admin/${res.adminToken}`;
      } catch (err) {
        app.querySelector('#next-error').textContent = err.message;
      }
    }),
  );

  // Keep the list fresh as friends join and open envelopes.
  const signature = (d) => JSON.stringify([d.people, d.rules, d.group.status, d.group.gifts, d.reveal]);
  startPolling(async () => {
    try {
      const fresh = await api('/admin', { token });
      if (isCurrent(ticket) && signature(fresh) !== signature(data) && !userIsBusy()) refresh();
    } catch {
      /* try again next tick */
    }
  });
}

// ---- Router ----------------------------------------------------------------

function route() {
  const [page, a, b] = location.hash.replace(/^#\/?/, '').split('/');
  const decode = (s) => {
    try {
      return decodeURIComponent(s || '');
    } catch {
      return '';
    }
  };
  if (page === 'join' && a && b) return renderJoin(decode(a), decode(b));
  if (page === 'me' && a) return renderMe(decode(a));
  if (page === 'admin' && a) return renderAdmin(decode(a));
  return renderHome();
}

window.addEventListener('hashchange', () => {
  window.scrollTo(0, 0);
  route();
  app.focus({ preventScroll: true });
});

route();

wireSoundToggle(document.getElementById('sound-toggle'));
