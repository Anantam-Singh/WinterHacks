// The JSON API. Framework-free: takes { method, path, headers, query, rawBody }
// and returns { status, body }. The Lambda handler and the local dev server
// both call this.
//
// The organizer can manage the group but can never read the draw. Each person
// can read exactly one assignment: their own.
import { draw, addPerson, removePerson, repairAfterRule, DrawError } from './draw.mjs';
import { newId, newSecret, hashSecret, makeToken, parseToken, secretMatches } from './tokens.mjs';
import { ConflictError, GoneError } from './store.mjs';
import { wishlistIdeas } from './ideas.mjs';

const MAX_PEOPLE = 150;
const MAX_THREAD = 200;
const MAX_IDEA_RUNS = 8;
const DAY_MS = 86_400_000;
const CURRENCIES = ['INR', 'USD', 'EUR', 'GBP'];

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function text(value, { max, required = false, missing, label }) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw new HttpError(400, `${label} must be text.`);
  const v = value.trim();
  if (required && !v) throw new HttpError(400, missing);
  if (v.length > max) throw new HttpError(400, `${label} can be at most ${max} characters.`);
  return v;
}

function isoDate(value, nowMs) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new HttpError(400, 'Pick the date you will swap gifts.');
  }
  // Date.parse rolls 31 February over to 3 March instead of refusing it.
  if (new Date(value).toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, 'That date does not exist. Pick another swap day.');
  }
  // A day of slack either side covers every time zone.
  if (Date.parse(value) < nowMs - 2 * DAY_MS) {
    throw new HttpError(400, 'Pick a swap day that is today or later.');
  }
  return value;
}

function budget(value) {
  if (value === null || value === undefined || value === '') {
    throw new HttpError(400, 'Set a budget as a whole number, up to 100000.');
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 100_000) {
    throw new HttpError(400, 'Set a budget as a whole number, up to 100000.');
  }
  return n;
}

function parseBody(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    /* fall through */
  }
  throw new HttpError(400, 'Request body must be a JSON object.');
}

function bearer(headers = {}) {
  const value = headers.authorization || headers.Authorization || '';
  return value.startsWith('Bearer ') ? value.slice(7).trim() : '';
}

// Groups and their people expire 45 days after the exchange (DynamoDB TTL).
const expiryFor = (exchangeDate) => Math.floor((Date.parse(exchangeDate) + 45 * DAY_MS) / 1000);

// "Hostel B-wing 2026" becomes "Hostel B-wing 2027"; other names stay as they are.
const nextYearName = (name) => name.replace(/\b(20\d\d)\b/g, (y) => String(Number(y) + 1));

const plusYear = (iso) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
};

const listNames = (names) =>
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

// Who drew this person. Only ever used server-side.
const santaOf = (group, participantId) =>
  Object.keys(group.assignments || {}).find((giver) => group.assignments[giver] === participantId) || null;

// A conversation as one side sees it: their own messages and the other
// side's, with no ids, so the person who was drawn never learns who asked.
const threadFor = (messages, myRole) =>
  messages
    .sort((a, b) => a.at - b.at)
    .map((m) => ({ mine: m.from === myRole, text: m.text, at: m.at }));

// Gift tracking. The giver's record says who they sent to, and the
// receiver's record says whose gift arrived, so a changed draw quietly
// resets both instead of carrying a stale "sent" to the wrong person.
const sentTo = (person, recipientId) => (person?.gift && person.gift.to === recipientId ? person.gift : null);
const arrivedFrom = (person, santaId) =>
  person?.arrived && santaId && person.arrived.from === santaId ? person.arrived : null;
// Whether someone has opened an envelope since names were last drawn. A small
// repair doesn't move drawnAt, so this never shows whose envelope changed.
const openedThisDraw = (group, person) => Boolean(group.drawnAt && person.seenChangeAt >= group.drawnAt);
// Once the organizer reveals the Santas, the draw is final.
function assertOpen(group) {
  if (group.revealedAt) throw new HttpError(409, 'The Santas have been revealed, so this group is closed.');
}

// The draw as loops of names, each person giving to the next and the last
// giving back to the first.
function loopsOf(assignments, nameOf) {
  const seen = new Set();
  const loops = [];
  for (const start of Object.keys(assignments)) {
    if (seen.has(start)) continue;
    const loop = [];
    for (let at = start; at && !seen.has(at); at = assignments[at]) {
      seen.add(at);
      loop.push(nameOf(at));
    }
    loops.push(loop);
  }
  return loops;
}

const giftView = (gift, arrived) => ({
  sent: Boolean(gift),
  sentAt: gift?.sentAt ?? null,
  courier: gift?.courier ?? '',
  tracking: gift?.tracking ?? '',
  arrived: Boolean(arrived),
  arrivedAt: arrived?.at ?? null,
});

// Without a real generator, ideas come from the wishlist (used in tests).
const offlineIdeas = async (input) => ({ source: 'wishlist', ideas: wishlistIdeas(input) });

export function createApi(store, { rng = Math.random, now = () => Date.now(), ideas = offlineIdeas } = {}) {
  async function withRetry(fn, attempts = 3) {
    for (let i = 1; ; i++) {
      try {
        return await fn();
      } catch (err) {
        if (!(err instanceof ConflictError) || i >= attempts) throw err;
      }
    }
  }

  async function asAdmin(req) {
    const token = parseToken(bearer(req.headers));
    const invalid = new HttpError(401, 'This organizer link is not valid. Check you copied all of it.');
    if (!token || token.who !== 'admin') throw invalid;
    const group = await store.getGroup(token.groupId);
    if (!group || !secretMatches(token.secret, group.adminHash)) throw invalid;
    return group;
  }

  async function asParticipant(req) {
    const token = parseToken(bearer(req.headers));
    const invalid = new HttpError(401, 'This private link is not valid. Check you copied all of it.');
    if (!token || token.who === 'admin') throw invalid;
    const [group, me] = await Promise.all([
      store.getGroup(token.groupId),
      store.getParticipant(token.groupId, token.who),
    ]);
    if (!group || !me || !secretMatches(token.secret, me.tokenHash)) throw invalid;
    if (!me.active) throw new HttpError(410, 'The organizer removed you from this group.');
    return { group, me };
  }

  async function activePeople(groupId) {
    const people = await store.listParticipants(groupId);
    return people.filter((p) => p.active).sort((a, b) => a.joinedAt - b.joinedAt);
  }

  const publicGroup = (group, active) => ({
    name: group.name,
    budget: group.budget,
    currency: group.currency,
    exchangeDate: group.exchangeDate,
    organizerName: group.organizerName,
    status: group.status,
    revealed: Boolean(group.revealedAt),
    peopleCount: active.length,
  });

  // Turn the draw engine's proof of impossibility into a sentence an
  // organizer can act on.
  function drawProblem(err, people, prefix, advice) {
    if (err.code === 'NEED_THREE') return new HttpError(400, err.message);
    const nameOf = (id) => people.find((p) => p.participantId === id)?.name;
    const stuck = (err.detail?.stuck || []).map(nameOf).filter(Boolean);
    const options = (err.detail?.options || []).map(nameOf).filter(Boolean);

    let why = '';
    if (stuck.length === 1) {
      why = ` ${stuck[0]} would have nobody they're allowed to draw.`;
    } else if (stuck.length > 1) {
      const pool = options.length ? listNames(options) : 'nobody';
      why = ` Between them, ${listNames(stuck)} could only draw ${pool}, so someone would be left without a name.`;
    }
    const fix = advice ?? (stuck.length ? ' Remove a rule that involves one of them.' : ' Remove a rule and try again.');
    return new HttpError(422, `${prefix}${why}${fix}`, { stuck, options });
  }

  const markChanged = (changedAt, givers) => {
    const next = { ...changedAt };
    for (const g of givers) next[g] = now();
    return next;
  };

  // ---- Routes -------------------------------------------------------------

  async function createGroup({ body }) {
    const name = text(body.name, { max: 60, required: true, missing: 'Give your group a name.', label: 'Group name' });
    const organizerName = text(body.organizerName, {
      max: 40,
      required: true,
      missing: 'Enter your name so friends know who invited them.',
      label: 'Your name',
    });
    const exchangeDate = isoDate(body.exchangeDate, now());
    const amount = budget(body.budget);
    const currency = CURRENCIES.includes(body.currency) ? body.currency : 'INR';

    const groupId = newId(8);
    const adminSecret = newSecret();
    const group = {
      groupId,
      name,
      organizerName,
      exchangeDate,
      budget: amount,
      currency,
      adminHash: hashSecret(adminSecret),
      joinCode: newId(6),
      status: 'open',
      exclusions: [],
      assignments: {},
      changedAt: {},
      shape: null,
      drawnAt: null,
      createdAt: now(),
      expiresAt: expiryFor(exchangeDate),
    };
    await store.createGroup(group);
    return {
      status: 201,
      body: { groupId, joinCode: group.joinCode, adminToken: makeToken(groupId, 'admin', adminSecret) },
    };
  }

  async function getInvite({ params, query }) {
    const group = await store.getGroup(params[0]);
    if (!group || query.code !== group.joinCode) {
      throw new HttpError(404, 'This invite link is not valid. Ask your organizer to send it again.');
    }
    return { status: 200, body: { group: publicGroup(group, await activePeople(group.groupId)) } };
  }

  async function join({ params, body }) {
    const name = text(body.name, { max: 40, required: true, missing: 'Enter your name.', label: 'Name' });
    const city = text(body.city, { max: 40, label: 'City' });
    const wishlist = text(body.wishlist, { max: 1000, label: 'Wishlist' });
    const notes = text(body.notes, { max: 500, label: 'Note for your Santa' });

    return withRetry(async () => {
      const group = await store.getGroup(params[0]);
      if (!group || body.code !== group.joinCode) {
        throw new HttpError(404, 'This invite link is not valid. Ask your organizer to send it again.');
      }
      assertOpen(group);
      const people = await activePeople(group.groupId);
      if (people.length >= MAX_PEOPLE) throw new HttpError(400, `This group is full (${MAX_PEOPLE} people).`);
      if (people.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
        throw new HttpError(
          409,
          `Someone called ${name} has already joined. Add a surname or initial so your organizer can tell you apart.`,
        );
      }

      const participantId = newId(6);
      const secret = newSecret();
      const me = {
        groupId: group.groupId,
        participantId,
        name,
        city,
        wishlist,
        notes,
        tokenHash: hashSecret(secret),
        active: true,
        joinedAt: now(),
        openedAt: null,
        seenChangeAt: null,
        expiresAt: group.expiresAt,
      };

      let next = group;
      if (group.status === 'drawn') {
        // Late arrival: splice them into the existing loop.
        const result = addPerson(group.assignments, participantId, group.exclusions, rng);
        next = { ...group, assignments: result.assignments, changedAt: markChanged(group.changedAt, result.changed) };
      }
      // Committing the group (even unchanged) bumps its version, so a draw
      // that started before this join retries and includes the newcomer.
      await store.commit({ group: next, expectedVersion: group.version, participants: [me] });
      return { status: 201, body: { participantId, token: makeToken(group.groupId, participantId, secret) } };
    });
  }

  function revealFor(group, people, participantId) {
    if (!group.revealedAt || group.status !== 'drawn') return null;
    const nameOf = (id) => people.find((p) => p.participantId === id)?.name || 'Someone who left';
    const santa = participantId ? santaOf(group, participantId) : null;
    const me = participantId ? people.find((p) => p.participantId === participantId) : null;
    const guessers = people.filter((p) => p.guess);
    return {
      at: group.revealedAt,
      santa: santa ? nameOf(santa) : null,
      loops: loopsOf(group.assignments, nameOf),
      guess: me?.guess ? { name: nameOf(me.guess), right: me.guess === santa } : null,
      guesses: {
        made: guessers.length,
        right: guessers.filter((p) => p.guess === santaOf(group, p.participantId)).length,
      },
      // Once everything is out in the open, totals are safe to show everyone.
      gifts: {
        sent: people.filter((p) => sentTo(p, group.assignments[p.participantId])).length,
        arrived: people.filter((p) => arrivedFrom(p, santaOf(group, p.participantId))).length,
      },
    };
  }

  // Before the reveal, anyone can lock in a guess at who their Santa is.
  // Nobody else sees it until the Santas are revealed.
  async function guessRoute(req) {
    const { group, me } = await asParticipant(req);
    if (group.status !== 'drawn') throw new HttpError(409, "Names haven't been drawn yet.");
    if (group.revealedAt) throw new HttpError(409, 'The Santas are already revealed.');
    const name = text(req.body.name, { max: 40, label: 'Name' });
    let guess = null;
    if (name) {
      const people = await activePeople(group.groupId);
      const person = people.find((p) => p.name.toLowerCase() === name.toLowerCase());
      if (!person) throw new HttpError(404, `${name} isn't in this group.`);
      if (person.participantId === me.participantId) throw new HttpError(400, "You can't be your own Santa.");
      guess = person.participantId;
    }
    await store.updateParticipant(me.groupId, me.participantId, { guess, guessedAt: guess ? now() : null });
    return { status: 200, body: { ok: true } };
  }

  async function getMe(req) {
    const { group, me } = await asParticipant(req);
    const people = await activePeople(group.groupId);

    let myDraw = null;
    let chat = null;
    let incoming = null;
    if (group.status === 'drawn') {
      const recipient = people.find((p) => p.participantId === group.assignments[me.participantId]);
      const santaId = santaOf(group, me.participantId);
      const [asSanta, withMySanta] = await Promise.all([
        recipient ? store.listMessages(group.groupId, me.participantId, recipient.participantId) : [],
        santaId ? store.listMessages(group.groupId, santaId, me.participantId) : [],
      ]);
      chat = { withRecipient: threadFor(asSanta, 'santa'), withSanta: threadFor(withMySanta, 'recipient') };
      if (santaId) {
        const santa = people.find((p) => p.participantId === santaId);
        incoming = giftView(sentTo(santa, me.participantId), arrivedFrom(me, santaId));
      }
      if (recipient) {
        const changed = group.changedAt?.[me.participantId];
        myDraw = {
          recipient: {
            name: recipient.name,
            city: recipient.city,
            wishlist: recipient.wishlist,
            notes: recipient.notes,
          },
          updated: Boolean(changed && me.openedAt && (!me.seenChangeAt || me.seenChangeAt < changed)),
          gift: giftView(sentTo(me, recipient.participantId), arrivedFrom(recipient, me.participantId)),
          ideas: ideasView(me, recipient.participantId),
        };
      }
    }

    return {
      status: 200,
      body: {
        group: publicGroup(group, people),
        people: people.map((p) => p.name),
        me: {
          name: me.name,
          city: me.city,
          wishlist: me.wishlist,
          notes: me.notes,
          opened: Boolean(me.openedAt),
        },
        draw: myDraw,
        guess: me.guess ? people.find((p) => p.participantId === me.guess)?.name ?? null : null,
        chat,
        incoming,
        reveal: revealFor(group, people, me.participantId),
      },
    };
  }

  // A Santa asks the person they drew something, or that person replies to
  // (or writes to) their Santa. Each side only ever sees "you" and the other
  // role, never a name, and the organizer has no way to read either.
  async function sendMessage(req) {
    const { group, me } = await asParticipant(req);
    if (group.status !== 'drawn') throw new HttpError(409, "Names haven't been drawn yet.");
    const body = text(req.body.text, { max: 500, required: true, missing: 'Write your message first.', label: 'Message' });

    let giver;
    let recipient;
    let from;
    if (req.body.to === 'recipient') {
      giver = me.participantId;
      recipient = group.assignments[giver];
      from = 'santa';
    } else if (req.body.to === 'santa') {
      giver = santaOf(group, me.participantId);
      recipient = me.participantId;
      from = 'recipient';
    } else {
      throw new HttpError(400, 'Choose who the message is for.');
    }
    if (!giver || !recipient) throw new HttpError(409, 'There is nobody to send that to right now.');

    const thread = await store.listMessages(group.groupId, giver, recipient);
    if (thread.length >= MAX_THREAD) {
      throw new HttpError(429, `This conversation has reached ${MAX_THREAD} messages.`);
    }
    await store.addMessage({
      groupId: group.groupId,
      giver,
      recipient,
      from,
      text: body,
      at: now(),
      id: newId(6),
      expiresAt: group.expiresAt,
    });
    return { status: 201, body: { ok: true } };
  }

  // Ideas are kept with the Santa, for the person they drew at the time, so a
  // changed draw never shows ideas meant for someone else.
  function ideasView(me, recipientId) {
    const saved = me.ideas && me.ideas.for === recipientId ? me.ideas : null;
    return {
      list: saved?.list ?? [],
      source: saved?.source ?? null,
      hint: saved?.hint ?? '',
      left: Math.max(0, MAX_IDEA_RUNS - (me.ideaRuns || 0)),
    };
  }

  // Gift ideas for the person this Santa drew. Each Santa gets a few runs.
  async function suggestIdeas(req) {
    const { group, me } = await asParticipant(req);
    const recipientId = group.status === 'drawn' ? group.assignments[me.participantId] : null;
    if (!recipientId) throw new HttpError(409, "Names haven't been drawn yet.");
    if ((me.ideaRuns || 0) >= MAX_IDEA_RUNS) {
      throw new HttpError(429, `You've used all ${MAX_IDEA_RUNS} rounds of ideas for this exchange.`);
    }
    const recipient = await store.getParticipant(group.groupId, recipientId);
    const hint = text(req.body.hint, { max: 300, label: 'What you know about them' });
    const result = await ideas({
      wishlist: recipient?.wishlist || '',
      city: recipient?.city || '',
      budget: group.budget,
      currency: group.currency,
      hint,
    });
    const saved = { for: recipientId, list: result.ideas, source: result.source, hint, at: now() };
    await store.updateParticipant(me.groupId, me.participantId, { ideas: saved, ideaRuns: (me.ideaRuns || 0) + 1 });
    return { status: 200, body: ideasView({ ...me, ideas: saved, ideaRuns: (me.ideaRuns || 0) + 1 }, recipientId) };
  }

  // The giver says the gift is on its way (or takes that back). Courier and
  // tracking number are optional and only shown to the person they drew.
  async function markSent(req) {
    const { group, me } = await asParticipant(req);
    const recipient = group.status === 'drawn' ? group.assignments[me.participantId] : null;
    if (!recipient) throw new HttpError(409, "Names haven't been drawn yet.");
    const gift =
      req.body.sent === false
        ? null
        : {
            to: recipient,
            sentAt: now(),
            courier: text(req.body.courier, { max: 40, label: 'Courier' }),
            tracking: text(req.body.tracking, { max: 60, label: 'Tracking number' }),
          };
    await store.updateParticipant(me.groupId, me.participantId, { gift });
    return { status: 200, body: { ok: true } };
  }

  // The person who was drawn says their gift arrived, which their Santa sees.
  async function markArrived(req) {
    const { group, me } = await asParticipant(req);
    const santa = group.status === 'drawn' ? santaOf(group, me.participantId) : null;
    if (!santa) throw new HttpError(409, "Names haven't been drawn yet.");
    const arrived = req.body.arrived === false ? null : { from: santa, at: now() };
    await store.updateParticipant(me.groupId, me.participantId, { arrived });
    return { status: 200, body: { ok: true } };
  }

  async function updateMe(req) {
    const { me } = await asParticipant(req);
    const { body } = req;
    const fields = {};
    if (body.city !== undefined) fields.city = text(body.city, { max: 40, label: 'City' });
    if (body.wishlist !== undefined) fields.wishlist = text(body.wishlist, { max: 1000, label: 'Wishlist' });
    if (body.notes !== undefined) fields.notes = text(body.notes, { max: 500, label: 'Note for your Santa' });
    if (Object.keys(fields).length) await store.updateParticipant(me.groupId, me.participantId, fields);
    return { status: 200, body: { ok: true } };
  }

  async function markOpened(req) {
    const { me } = await asParticipant(req);
    await store.updateParticipant(me.groupId, me.participantId, {
      openedAt: me.openedAt || now(),
      seenChangeAt: now(),
    });
    return { status: 200, body: { ok: true } };
  }

  async function getAdmin(req) {
    const group = await asAdmin(req);
    const people = await activePeople(group.groupId);

    // Totals only. If the organizer also plays and could see which people
    // had sent, matching that against their own "your Santa sent it" would
    // tell them who their Santa is.
    let gifts = null;
    if (group.status === 'drawn') {
      const santaFor = Object.fromEntries(Object.entries(group.assignments).map(([g, r]) => [r, g]));
      gifts = {
        sent: people.filter((p) => sentTo(p, group.assignments[p.participantId])).length,
        arrived: people.filter((p) => arrivedFrom(p, santaFor[p.participantId])).length,
      };
    }

    return {
      status: 200,
      body: {
        group: {
          ...publicGroup(group, people),
          groupId: group.groupId,
          joinCode: group.joinCode,
          drawnAt: group.drawnAt,
          shape: group.shape,
          gifts,
          lastYear: (group.lastYear || []).length,
        },
        reveal: revealFor(group, people, null),
        people: people.map((p) => ({
          id: p.participantId,
          name: p.name,
          city: p.city,
          hasWishlist: Boolean(p.wishlist),
          opened: openedThisDraw(group, p),
        })),
        rules: group.exclusions,
      },
    };
  }

  async function addRule(req) {
    return withRetry(async () => {
      const group = await asAdmin(req);
      assertOpen(group);
      const people = await activePeople(group.groupId);
      const ids = people.map((p) => p.participantId);
      const { a, b } = req.body;
      if (!ids.includes(a) || !ids.includes(b)) throw new HttpError(400, 'Pick two people from the group.');
      if (a === b) throw new HttpError(400, 'Pick two different people.');
      if (group.exclusions.some(([x, y]) => (x === a && y === b) || (x === b && y === a))) {
        throw new HttpError(409, 'That rule already exists.');
      }
      const exclusions = [...group.exclusions, [a, b]];
      const nameOf = (id) => people.find((p) => p.participantId === id).name;
      const prefix = `Can't keep ${nameOf(a)} and ${nameOf(b)} apart: there would be no valid draw.`;
      const advice =
        ids.length <= 3
          ? ' With only 3 people, everyone has to be allowed to draw everyone. Invite more people first.'
          : ' Remove another rule first, or invite more people.';

      let next = { ...group, exclusions };
      try {
        if (group.status === 'drawn') {
          const result = repairAfterRule(group.assignments, exclusions, rng);
          next = { ...next, assignments: result.assignments, changedAt: markChanged(group.changedAt, result.changed) };
        } else if (ids.length >= 3) {
          draw(ids, exclusions, rng); // feasibility check only
        }
      } catch (err) {
        if (err instanceof DrawError) throw drawProblem(err, people, prefix, advice);
        throw err;
      }
      await store.commit({ group: next, expectedVersion: group.version });
      // Same answer whether or not any envelope changed. Otherwise an
      // organizer could add "keep A and B apart" just to learn if A drew B.
      return { status: 200, body: { ok: true } };
    });
  }

  async function deleteRule(req) {
    return withRetry(async () => {
      const group = await asAdmin(req);
      assertOpen(group);
      const { a, b } = req.body;
      const exclusions = group.exclusions.filter(([x, y]) => !((x === a && y === b) || (x === b && y === a)));
      await store.commit({ group: { ...group, exclusions }, expectedVersion: group.version });
      return { status: 200, body: { ok: true } };
    });
  }

  async function runDraw(req) {
    return withRetry(async () => {
      const group = await asAdmin(req);
      assertOpen(group);
      if (group.status === 'drawn' && req.body.redraw !== true) {
        throw new HttpError(409, 'Names are already drawn.');
      }
      const people = await activePeople(group.groupId);
      const ids = people.map((p) => p.participantId);
      // Last year's pairs, matched by name: nobody gives to the same person again.
      const idByName = new Map(people.map((p) => [p.name.toLowerCase(), p.participantId]));
      const lastYear = (group.lastYear || [])
        .map(([giver, recipient]) => [idByName.get(giver), idByName.get(recipient), true])
        .filter(([a, b]) => a && b);
      let result;
      let repeats = false;
      try {
        result = draw(ids, [...group.exclusions, ...lastYear], rng);
      } catch (err) {
        if (!(err instanceof DrawError)) throw err;
        if (!lastYear.length) throw drawProblem(err, people, 'These rules leave no valid draw.');
        // Too few people to avoid every repeat: keep the organizer's rules and allow some.
        try {
          result = draw(ids, group.exclusions, rng);
          repeats = true;
        } catch (again) {
          if (again instanceof DrawError) throw drawProblem(again, people, 'These rules leave no valid draw.');
          throw again;
        }
      }
      // Anyone who opened an envelope from an earlier draw, even one that was
      // cancelled since, gets this one sealed with an "updated" note.
      const changedAt = markChanged({}, ids);
      await store.commit({
        group: { ...group, status: 'drawn', assignments: result.assignments, shape: result.shape, drawnAt: now(), changedAt },
        expectedVersion: group.version,
      });
      return { status: 200, body: { ok: true, shape: result.shape, repeats } };
    });
  }

  // After the reveal: start next year's group with the same budget and date,
  // remembering who gave to whom so nobody draws the same person again.
  async function nextYearRoute(req) {
    const group = await asAdmin(req);
    if (!group.revealedAt) throw new HttpError(409, 'Reveal the Santas first, then start next year.');
    const people = await store.listParticipants(group.groupId);
    const nameOf = (id) => people.find((p) => p.participantId === id)?.name.toLowerCase();
    const lastYear = Object.entries(group.assignments)
      .map(([giver, recipient]) => [nameOf(giver), nameOf(recipient)])
      .filter(([a, b]) => a && b);

    const exchangeDate = plusYear(group.exchangeDate);
    const groupId = newId(8);
    const adminSecret = newSecret();
    const next = {
      groupId,
      name: nextYearName(group.name),
      organizerName: group.organizerName,
      exchangeDate,
      budget: group.budget,
      currency: group.currency,
      adminHash: hashSecret(adminSecret),
      joinCode: newId(6),
      status: 'open',
      exclusions: [],
      lastYear,
      assignments: {},
      changedAt: {},
      shape: null,
      drawnAt: null,
      createdAt: now(),
      expiresAt: expiryFor(exchangeDate),
    };
    await store.createGroup(next);
    return {
      status: 201,
      body: { groupId, joinCode: next.joinCode, adminToken: makeToken(groupId, 'admin', adminSecret), name: next.name },
    };
  }

  // Swap day: everyone learns who their Santa was. Can't be undone, and the
  // group closes so nothing can change the pairs afterwards.
  async function revealRoute(req) {
    return withRetry(async () => {
      const group = await asAdmin(req);
      if (group.status !== 'drawn') throw new HttpError(409, 'Draw names first.');
      if (!group.revealedAt) {
        await store.commit({ group: { ...group, revealedAt: now() }, expectedVersion: group.version });
      }
      return { status: 200, body: { ok: true } };
    });
  }

  async function removePersonRoute(req) {
    return withRetry(async () => {
      const group = await asAdmin(req);
      assertOpen(group);
      const pid = req.params[0];
      const person = await store.getParticipant(group.groupId, pid);
      if (!person || !person.active) throw new HttpError(404, 'That person is not in this group.');
      const people = await activePeople(group.groupId);

      const exclusions = group.exclusions.filter(([a, b]) => a !== pid && b !== pid);
      let next = { ...group, exclusions };
      let method = 'none';
      if (group.status === 'drawn') {
        let result;
        try {
          result = removePerson(group.assignments, pid, exclusions, rng);
        } catch (err) {
          if (err instanceof DrawError) {
            throw drawProblem(
              err,
              people.filter((p) => p.participantId !== pid),
              `Removing ${person.name} would leave no valid draw with the current rules.`,
              ' Remove one of those rules first, then remove them again.',
            );
          }
          throw err;
        }
        method = result.method;
        const changedAt = markChanged(group.changedAt, result.changed);
        delete changedAt[pid];
        next =
          method === 'reset'
            ? { ...next, status: 'open', assignments: {}, changedAt: {}, shape: null, drawnAt: null }
            : { ...next, assignments: result.assignments, changedAt };
      }
      await store.commit({
        group: next,
        expectedVersion: group.version,
        participants: [{ ...person, active: false, removedAt: now() }],
      });
      // Don't tell the organizer whether one or two envelopes changed: that
      // would hint at how the dropout's Santa and recipient are related.
      const reported = method === 'handoff' || method === 'swap' ? 'repaired' : method;
      return { status: 200, body: { ok: true, method: reported } };
    });
  }

  const routes = [
    ['POST', /^\/api\/groups$/, createGroup],
    ['GET', /^\/api\/groups\/([\w-]+)\/invite$/, getInvite],
    ['POST', /^\/api\/groups\/([\w-]+)\/join$/, join],
    ['GET', /^\/api\/me$/, getMe],
    ['PUT', /^\/api\/me$/, updateMe],
    ['POST', /^\/api\/me\/opened$/, markOpened],
    ['POST', /^\/api\/me\/messages$/, sendMessage],
    ['PUT', /^\/api\/me\/gift$/, markSent],
    ['PUT', /^\/api\/me\/arrived$/, markArrived],
    ['POST', /^\/api\/me\/ideas$/, suggestIdeas],
    ['PUT', /^\/api\/me\/guess$/, guessRoute],
    ['GET', /^\/api\/admin$/, getAdmin],
    ['POST', /^\/api\/admin\/rules$/, addRule],
    ['POST', /^\/api\/admin\/rules\/delete$/, deleteRule],
    ['POST', /^\/api\/admin\/draw$/, runDraw],
    ['POST', /^\/api\/admin\/reveal$/, revealRoute],
    ['POST', /^\/api\/admin\/next$/, nextYearRoute],
    ['POST', /^\/api\/admin\/people\/([\w-]+)\/remove$/, removePersonRoute],
  ];

  return async function handle(req) {
    try {
      const path = (req.path || '/').replace(/\/+$/, '') || '/';
      let pathMatched = false;
      for (const [method, pattern, fn] of routes) {
        const match = path.match(pattern);
        if (!match) continue;
        pathMatched = true;
        if (req.method !== method) continue;
        const body = parseBody(req.rawBody);
        return await fn({ ...req, query: req.query || {}, headers: req.headers || {}, body, params: match.slice(1) });
      }
      throw new HttpError(pathMatched ? 405 : 404, pathMatched ? 'Method not allowed.' : 'Not found.');
    } catch (err) {
      if (err instanceof HttpError) return { status: err.status, body: { error: err.message, ...err.extra } };
      if (err instanceof ConflictError) {
        return { status: 409, body: { error: 'Several changes arrived at once. Refresh and try again.' } };
      }
      if (err instanceof GoneError) {
        return { status: 410, body: { error: 'The organizer removed you from this group.' } };
      }
      console.error(err);
      return { status: 500, body: { error: 'Something went wrong on our side. Try again in a moment.' } };
    }
  };
}
