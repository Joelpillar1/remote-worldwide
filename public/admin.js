/* The private sign-up list. The key never leaves this browser tab. */

const KEY = 'rw-admin-key';

const form = document.querySelector('#ad-form');
const keyInput = document.querySelector('#ad-key');
const loadButton = document.querySelector('#ad-load');
const note = document.querySelector('#ad-note');
const countLabel = document.querySelector('#ad-count');
const rows = document.querySelector('#ad-rows');
const csvButton = document.querySelector('#ad-csv');
const reloadButton = document.querySelector('#ad-reload');

const FIELDS = ['work', 'level', 'size', 'region', 'priorities'];
let list = [];
let key = '';

function readKey() {
  try {
    return sessionStorage.getItem(KEY) ?? '';
  } catch {
    return '';
  }
}

function writeKey(value) {
  try {
    if (value) sessionStorage.setItem(KEY, value);
    else sessionStorage.removeItem(KEY);
  } catch {
    // The page still works without storage.
  }
}

function empty(message) {
  rows.innerHTML = `<tr><td colspan="5" class="ad-empty">${message}</td></tr>`;
}

function answersText(answers) {
  if (!answers || typeof answers !== 'object') return '—';
  const parts = [];
  for (const field of FIELDS) {
    const value = answers[field];
    if (Array.isArray(value) && value.length) parts.push(value.join(', '));
    else if (typeof value === 'string' && value) parts.push(value);
  }
  return parts.length ? parts.join(' · ') : '—';
}

function dateText(value) {
  const date = new Date(`${value ?? ''}`.replace(' ', 'T') + 'Z');
  if (Number.isNaN(date.getTime())) return value ?? '';
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function render() {
  if (!list.length) {
    empty('No sign-ups yet.');
    countLabel.textContent = '0 sign-ups.';
    return;
  }
  rows.innerHTML = '';
  for (const person of list) {
    const row = document.createElement('tr');

    const joined = document.createElement('td');
    joined.textContent = dateText(person.joinedAt);

    const name = document.createElement('td');
    name.textContent = person.name || '—';

    const email = document.createElement('td');
    email.textContent = person.email;

    const answers = document.createElement('td');
    answers.className = 'ad-answers';
    answers.textContent = answersText(person.answers);

    const remove = document.createElement('td');
    remove.className = 'ad-cell-remove';
    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'ad-remove';
    removeButton.textContent = 'Delete';
    removeButton.setAttribute('aria-label', `Delete ${person.email}`);
    removeButton.addEventListener('click', () => removePerson(person));
    remove.append(removeButton);

    row.append(joined, name, email, answers, remove);
    rows.append(row);
  }
  countLabel.textContent = `${list.length} sign-up${list.length === 1 ? '' : 's'}, newest first.`;
}

async function removePerson(person) {
  if (!confirm(`Delete ${person.email}? This cannot be undone.`)) return;
  note.textContent = 'Deleting…';
  try {
    const response = await fetch('/api/admin/signups', {
      method: 'DELETE',
      headers: { 'x-admin-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({ email: person.email }),
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) {
      note.textContent = 'That key is wrong.';
      return;
    }
    if (!response.ok) throw new Error('delete failed');
    list = list.filter((item) => item.email !== person.email);
    render();
    csvButton.disabled = list.length === 0;
    note.textContent = data.removed ? `Deleted ${person.email}.` : `No row for ${person.email}.`;
  } catch {
    note.textContent = 'The sign-up could not be deleted. Try again.';
  }
}

async function load() {
  // With no key the request still goes out: the owner cookie may open it.
  loadButton.disabled = true;
  note.textContent = 'Loading…';

  try {
    const response = await fetch('/api/admin/signups', {
      headers: { 'x-admin-key': key, accept: 'application/json' },
    });
    const data = await response.json().catch(() => ({}));

    if (response.status === 401) {
      note.textContent = key ? 'That key is wrong.' : 'Sign in on the board with the owner account, or enter the key.';
      list = [];
      render();
      empty(key ? 'Wrong key.' : 'No access.');
      return;
    }
    if (response.status === 503) {
      note.textContent = data.error ?? 'The list is not open yet.';
      return;
    }
    if (!response.ok) throw new Error('load failed');

    list = Array.isArray(data.signups) ? data.signups : [];
    writeKey(key);
    render();
    note.textContent = list.length
      ? key
        ? 'Loaded. Save the key if you want to come back.'
        : 'Loaded with your owner sign-in.'
      : 'The list is empty.';
    csvButton.disabled = list.length === 0;
    reloadButton.disabled = false;
  } catch {
    note.textContent = 'The list could not load. Check your connection and try again.';
  } finally {
    loadButton.disabled = false;
  }
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function download() {
  const header = ['joined', 'name', 'email', 'work', 'level', 'size', 'region', 'priorities'];
  const lines = [header.join(',')];
  for (const person of list) {
    const answers = person.answers ?? {};
    lines.push(
      [
        person.joinedAt ?? '',
        person.name ?? '',
        person.email ?? '',
        answers.work ?? '',
        answers.level ?? '',
        answers.size ?? '',
        answers.region ?? '',
        Array.isArray(answers.priorities) ? answers.priorities.join('; ') : (answers.priorities ?? ''),
      ]
        .map(csvCell)
        .join(','),
    );
  }
  const blob = new Blob([`${lines.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `signups-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  key = keyInput.value.trim();
  load();
});
csvButton.addEventListener('click', download);
reloadButton.addEventListener('click', load);

key = readKey();
if (key) keyInput.value = key;
load();
