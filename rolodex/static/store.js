// The rolodex lives in an Antfly database running in this tab (WASM, in memory).
// Every lookup below is an Antfly full-text query; JavaScript only checks that a
// returned entry's name really is what was said.

// "Ilse Vandermolen's" -> [{t:'ilse'}, {t:'vandermolen'}], with offsets into the original text.
function tokens(text) {
  const out = [];
  for (const match of String(text).matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu)) {
    const word = match[0].replace(/['’]s$/iu, '');
    const t = word.normalize('NFKD').replace(/[\u0300-\u036f'’]/gu, '').toLowerCase();
    if (t) out.push({t, from: match.index, to: match.index + word.length});
  }
  return out;
}
const joined = (list) => list.map((token) => token.t).join('');

function editDistance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({length: b.length + 1}, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (row[j] < best) best = row[j];
    }
    if (best > limit) return limit + 1;
    previous = row;
  }
  return previous[b.length];
}
// Speech recognition garbles unfamiliar names by a letter or two; short names must be exact.
const tolerance = (length) => length < 5 ? 0 : length < 7 ? 1 : 2;
const close = (heard, name) => editDistance(heard, name, tolerance(name.length)) <= tolerance(name.length);

/** `api` is a bound Antfly embedded API with `entries` already indexed. */
export function createRolodex(api, entries, {loadMs = 0} = {}) {
  // Antfly finds and ranks; the card contents come from the entry it points at.
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const hits = (query, limit = 12) => api.searchHits(api.search({full_text_search: query, limit, fields: ['name']}))
    .filter((hit) => byId.has(hit._id)).map((hit) => ({...byId.get(hit._id), score: hit._score}));
  // Cast a wide net here; the comparison against each entry's names is the strict part.
  const fuzzy = (field, word) => ({fuzzy: {field, query: word, max_edits: word.length < 5 ? 1 : 2}});

  // Names that identify an entry on their own, said anywhere in the window.
  // Proper nouns only: Whisper capitalizes "Visa" the company but not "a work visa".
  function namedInText(text, words, found) {
    // Also offer each adjacent pair fused, so "sales force" can find Salesforce.
    const fused = words.slice(1).map((word, at) => words[at].t + word.t).filter((pair) => pair.length >= 7);
    for (const entry of hits({match: {field: 'aliases', text: `${text} ${fused.join(' ')}`}}, 25)) {
      for (const alias of entry.aliases) {
        const name = tokens(alias), target = joined(name);
        for (let size = Math.max(1, name.length - 1); size <= name.length + 1 && !found.has(entry.id); size++) {
          for (let at = 0; at + size <= words.length; at++) {
            const window = words.slice(at, at + size);
            if (joined(window) !== target) continue;
            const heard = text.slice(window[0].from, window[size - 1].to);
            // …unless a long name was merely split or fused ("sales force" for Salesforce).
            const respaced = size !== name.length && target.length >= 7;
            if (!respaced && !entry.any_case && !/^[\p{Lu}\p{N}]/u.test(heard)) continue;
            // "May" opening a sentence is usually not the month.
            if (entry.mid_sentence && (at === 0 || /[.!?]\s*$/.test(text.slice(words[at - 1].to, window[0].from)))) continue;
            found.set(entry.id, {entry, heard, via: 'name', from: window[0].from, to: window[size - 1].to});
            break;
          }
        }
      }
    }
    // "North Chicago" is not also Chicago: drop a name that sits inside a longer one.
    const spans = [...found.values()];
    for (const inner of spans) {
      if (spans.some((outer) => outer.from <= inner.from && outer.to >= inner.to && outer.to - outer.from > inner.to - inner.from)) found.delete(inner.entry.id);
    }
  }

  // A recognized person or organization, possibly misheard: fuzzy lookup, then
  // a strict comparison. Returns the entries for which it is only a first name
  // or a short form, which need context to choose between.
  function namedByMention(mention, found) {
    const said = tokens(mention.text);
    if (!said.length) return [];
    const whole = joined(said);
    const words = [...new Set([whole, ...said.map((token) => token.t)])].filter((word) => word.length >= 3);
    const query = {disjuncts: [
      {match: {field: 'aliases', text: mention.text}}, {match: {field: 'weak_aliases', text: mention.text}},
      ...words.flatMap((word) => [fuzzy('aliases', word), fuzzy('weak_aliases', word)]),
    ]};
    const weak = [];
    for (const entry of hits(query, 25)) {
      // Dates are matched exactly, in namedInText: "Mandy" is not Monday.
      if (found.has(entry.id) || entry.kind === 'time') continue;
      // The full name may sit inside a longer mention ("Zoltan Farkas's team").
      const strong = entry.aliases.some((alias) => {
        const name = tokens(alias), target = joined(name);
        for (let size = Math.max(1, name.length - 1); size <= Math.min(said.length, name.length + 1); size++) {
          for (let at = 0; at + size <= said.length; at++) if (close(joined(said.slice(at, at + size)), target)) return true;
        }
        return false;
      });
      if (strong) { found.set(entry.id, {entry, heard: mention.text, via: 'name'}); continue; }
      // A bare first name must be the whole mention: "Jarek Kowalski" is not one of our Jareks.
      // (GLiNER's person/organization label is too unreliable on misheard names to filter on.)
      if (entry.weak_aliases.some((alias) => close(whole, joined(tokens(alias))))) weak.push(entry);
    }
    return weak;
  }

  // GLiNER sometimes skips a plain first name ("Callum is still waiting on…"). Find
  // capitalized words that are exactly a person's first name in the rolodex.
  // These carry less evidence than a recognized mention, so match() is stricter with them.
  function firstNamesInText(text, words, mentions) {
    const covered = new Set(mentions.flatMap((mention) => tokens(mention.text).map((token) => token.t)));
    const out = new Map();
    for (const entry of hits({match: {field: 'weak_aliases', text}}, 40)) {
      if (entry.kind !== 'person') continue;
      for (const alias of entry.weak_aliases) {
        const name = joined(tokens(alias));
        words.forEach((word, at) => {
          if (word.t !== name || covered.has(name) || !/^\p{Lu}/u.test(text[word.from])) return;
          const before = text.slice(at ? words[at - 1].to : 0, word.from), next = words[at + 1];
          const initial = at === 0 || /[.!?]/.test(before);
          // A capitalized word right after it means a longer name we do not know.
          if (next && /^\p{Lu}/u.test(text[next.from]) && /^\s+$/.test(text.slice(word.to, next.from))) return;
          const key = word.from;
          if (!out.has(key)) out.set(key, {mention: {text: text.slice(word.from, word.to), kind: 'person'}, weak: [], unrecognized: true, initial});
          out.get(key).weak.push(entry);
        });
      }
    }
    return [...out.values()];
  }

  // Several entries share this first name. Ask Antfly which of them the
  // surrounding talk is about; abstain unless one clearly leads.
  function chooseByContext(mention, candidates, context, margin) {
    if (!context.trim()) return null;
    const ids = new Set(candidates.map((entry) => entry.id));
    const ranked = hits({conjuncts: [
      {match: {field: 'weak_aliases', text: mention.text}},
      {disjuncts: ['body', 'description', 'name'].map((field) => ({match: {field, text: context}}))},
    ]}, 25).filter((entry) => ids.has(entry.id));
    // BM25 over each entry's text: the leader must clearly outscore the runner-up.
    return ranked.length && ranked[0].score >= margin * (ranked[1]?.score ?? 0) ? ranked[0] : null;
  }

  const byName = new Map(entries.map((entry) => [entry.name, entry]));

  return {
    count: entries.length, loadMs,
    /** The entry with exactly this name, for following a link from one card to another. */
    named: (name) => byName.get(name),
    /** Every name and alias except dates: the dictionary Whisper is biased toward. */
    names: [...new Set(entries.filter((entry) => entry.kind !== 'time').flatMap((entry) => [entry.name, ...entry.aliases]))],
    /**
     * Entries named in one transcript window. `mentions` are GLiNER's people and
     * organizations; `context` is earlier speech; `active` holds entry ids
     * already shown this session. Returns [{entry, heard, via}].
     */
    match({text, mentions = [], context = '', active = new Set()}) {
      const found = new Map();
      const words = tokens(text);
      namedInText(text, words, found);
      const pending = [];
      for (const mention of mentions) {
        const weak = namedByMention(mention, found);
        if (weak.length) pending.push({mention, weak});
      }
      pending.push(...firstNamesInText(text, words, mentions));
      // Other names in the same breath are the best evidence: "Jarek at Qualcomm".
      const nearby = (skip) => [...mentions.filter((m) => m !== skip).map((m) => m.text),
        ...[...found.values()].map((match) => match.entry.name)].join(' ');
      for (const {mention, weak, unrecognized, initial} of pending) {
        const open = weak.filter((entry) => !found.has(entry.id));
        if (!open.length) continue;
        let entry = null, via = 'first-name';
        // A sentence-initial capital proves nothing ("Will that work?"), so it needs context.
        if (open.length === 1 && !(unrecognized && initial)) entry = open[0];
        else {
          via = 'context';
          const shown = open.filter((candidate) => active.has(candidate.id));
          entry = (open.length > 1 ? chooseByContext(mention, open, nearby(mention), 1.3) : null)
            ?? (shown.length === 1 ? shown[0] : null)
            ?? (open.length > 1 ? chooseByContext(mention, open, `${context} ${text}`, 1.5) : null);
        }
        if (entry) found.set(entry.id, {entry, heard: mention.text, via});
      }
      return [...found.values()];
    },
    /** Typed lookup: entries the query names, then entries whose text is about it. */
    search(query, limit = 5) {
      const named = new Map();
      const weak = namedByMention({text: query}, named);
      const about = hits({disjuncts: ['name', 'description', 'body'].map((field) => ({match: {field, text: query}}))}, limit);
      const seen = new Set();
      return [...[...named.values()].map((match) => match.entry), ...weak, ...about]
        .filter((entry) => !seen.has(entry.id) && seen.add(entry.id)).slice(0, limit);
    },
    close() { api.close(); },
  };
}

/**
 * Entries for the dates people say in a standup: "today", weekdays, months, quarters.
 * Each is a view over the existing records, made here and not at build time because
 * the records carry day offsets from today.
 */
export function timeEntries(entries, now = new Date()) {
  const records = [...new Map(entries.flatMap((entry) => entry.items).map((item) => [JSON.stringify(item), item])).values()];
  const date = (offset) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const offset = (when) => Math.round((when - date(0)) / 86400000);
  const short = (when) => when.toLocaleDateString('en-US', {month: 'short', day: 'numeric'});
  const out = [];
  // `from`..`to` are day offsets, inclusive.
  const add = (name, detail, from, to, aliases, flags = {}) => {
    const items = records.filter((item) => item.days >= from && item.days <= to);
    const span = from === to ? short(date(from)) : `${short(date(from))} to ${short(date(to))}`;
    out.push({id: `time:${name.toLowerCase().replace(/\s+/g, '-')}`, name, kind: 'time', detail, aliases, weak_aliases: [],
      description: `${span}. ${items.length ? `${items.length} Catfly record${items.length === 1 ? '' : 's'}.` : 'Nothing on record.'}`,
      body: '', contacts: [], related: [], items, ...flags});
  };
  add('Today', 'Day', 0, 0, ['Today'], {any_case: true});
  add('Tomorrow', 'Day', 1, 1, ['Tomorrow'], {any_case: true});
  add('Yesterday', 'Day', -1, -1, ['Yesterday'], {any_case: true});
  // Weeks run Monday to Sunday.
  const monday = -((now.getDay() + 6) % 7);
  add('This week', 'Week', monday, monday + 6, ['This week'], {any_case: true});
  add('Next week', 'Week', monday + 7, monday + 13, ['Next week'], {any_case: true});
  add('Last week', 'Week', monday - 7, monday - 1, ['Last week'], {any_case: true});
  // A weekday means its next occurrence, today included.
  for (let ahead = 0; ahead < 7; ahead++) {
    const name = date(ahead).toLocaleDateString('en-US', {weekday: 'long'});
    add(name, 'Day', ahead, ahead, [name]);
  }
  // A month or quarter means whichever occurrence is nearest: the current one, else the closer of last and next.
  const nearest = (startMonth, months) => [-1, 0, 1].map((year) => {
    const from = offset(new Date(now.getFullYear() + year, startMonth, 1)), to = offset(new Date(now.getFullYear() + year, startMonth + months, 0));
    return {from, to, distance: from > 0 ? from : to < 0 ? -to : 0};
  }).sort((a, b) => a.distance - b.distance)[0];
  for (let month = 0; month < 12; month++) {
    const name = new Date(2000, month, 1).toLocaleDateString('en-US', {month: 'long'}), {from, to} = nearest(month, 1);
    add(name, `Month · ${date(from).getFullYear()}`, from, to, [name], name === 'May' ? {mid_sentence: true} : {});
  }
  ['first', 'second', 'third', 'fourth'].forEach((ordinal, at) => {
    const {from, to} = nearest(at * 3, 3), number = ['one', 'two', 'three', 'four'][at];
    add(`Q${at + 1}`, `Quarter · ${date(from).getFullYear()}`, from, to, [`Q${at + 1}`, `Q ${number}`, `${ordinal} quarter`, `quarter ${number}`], {any_case: true});
  });
  return out;
}

/** The fields Antfly indexes for one entry; the rest of the entry is only displayed. */
export const searchable = ({id, name, kind, description, aliases, weak_aliases, body}) => [id, {name, kind, description, aliases, weak_aliases, body}];

/** Start Antfly in this tab and load every entry into it. */
export async function openRolodex() {
  const started = performance.now();
  const [{instantiateAntflyEmbeddedApiFromUrl}, response] = await Promise.all([
    import('./db/antfly_embedded_wasm_client.mjs'),
    fetch(new URL('./entries.json', import.meta.url), {cache: 'no-cache'}),
  ]);
  if (!response.ok) throw new Error(`entries.json: HTTP ${response.status}`);
  const stored = await response.json();
  const entries = [...stored, ...timeEntries(stored)];
  const api = await instantiateAntflyEmbeddedApiFromUrl(new URL('./db/antfly.wasm', import.meta.url));
  api.open();
  api.putMany(Object.fromEntries(entries.map(searchable)));
  api.runUntilIdle(); // hosted profile: the page drives indexing
  return createRolodex(api, entries, {loadMs: Math.round(performance.now() - started)});
}
