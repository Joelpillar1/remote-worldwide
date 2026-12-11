const LIMIT = 50;

const jobsList = document.querySelector('#jobs');
const searchInput = document.querySelector('#search');
const clearButton = document.querySelector('#clear-filters');
const savedToggle = document.querySelector('#saved-toggle');
const savedCount = document.querySelector('#saved-count');
const countLabel = document.querySelector('#result-count');
const updatedLabel = document.querySelector('#result-updated');
const emptyBox = document.querySelector('#empty');
const moreBox = document.querySelector('#more');
const moreButton = document.querySelector('#more-button');
const sideSavedList = document.querySelector('#side-saved');
const sideAppliedList = document.querySelector('#side-applied');
const sideSavedCount = document.querySelector('#side-saved-count');
const sideAppliedCount = document.querySelector('#side-applied-count');
const sideSavedEmpty = document.querySelector('#side-saved-empty');
const sideAppliedEmpty = document.querySelector('#side-applied-empty');
const sideSavedPager = document.querySelector('#side-saved-pager');
const sideAppliedPager = document.querySelector('#side-applied-pager');
const sideSavedPrev = document.querySelector('#side-saved-prev');
const sideSavedNext = document.querySelector('#side-saved-next');
const sideSavedStatus = document.querySelector('#side-saved-status');
const sideAppliedPrev = document.querySelector('#side-applied-prev');
const sideAppliedNext = document.querySelector('#side-applied-next');
const sideAppliedStatus = document.querySelector('#side-applied-status');
const sideToggle = document.querySelector('#side-toggle');
const sideClose = document.querySelector('#side-close');
const sideVeil = document.querySelector('#side-veil');
const sideBadge = document.querySelector('#side-badge');
const profileAvatar = document.querySelector('#profile-avatar');
const profileInitials = document.querySelector('#profile-initials');
const profileName = document.querySelector('#profile-name');
const profileEmail = document.querySelector('#profile-email');
const profileAction = document.querySelector('#profile-action');

const state = {
  q: '',
  company: '',
  department: '',
  source: '',
  offset: 0,
  loading: false,
};

const SAVED_KEY = 'remote-worldwide:saved';
const APPLIED_KEY = 'remote-worldwide:applied';
const USER_KEY = 'rw-user';

function readIds(key) {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((id) => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeIds(key, set) {
  try {
    localStorage.setItem(key, JSON.stringify([...set]));
  } catch {
    // Storage can be full or blocked. The page still works without it.
  }
}

const saved = readIds(SAVED_KEY);
const applied = readIds(APPLIED_KEY);
let savedOnly = false;

const jobCache = new Map();
const SIDE_PAGE = 5;

const params = new URLSearchParams(location.search);
state.q = params.get('q') ?? '';
state.company = params.get('company') ?? '';
state.department = params.get('department') ?? '';
state.source = params.get('source') ?? '';
searchInput.value = state.q;

function createDropdown(root, onChange) {
  const button = root.querySelector('.dropdown-button');
  const valueLabel = root.querySelector('.dropdown-button .value');
  const menu = root.querySelector('.dropdown-menu');
  const name = root.dataset.dropdown;
  let options = [];
  let selected = '';
  let isOpen = false;

  function paint() {
    menu.replaceChildren(
      ...options.map((option, index) => {
        const item = document.createElement('li');
        item.className = 'dropdown-option';
        item.id = `${name}-option-${index}`;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(option.value === selected));
        item.tabIndex = -1;
        item.textContent = option.label;
        item.addEventListener('click', () => choose(option.value));
        return item;
      }),
    );

    const current = options.find((option) => option.value === selected) ?? options[0];
    valueLabel.textContent = current ? current.label : '';
  }

  function focusOption(index) {
    const nodes = [...menu.children];
    if (nodes.length === 0) return;
    const next = Math.max(0, Math.min(index, nodes.length - 1));
    nodes.forEach((node, position) => node.classList.toggle('is-active', position === next));
    nodes[next].focus();
    nodes[next].scrollIntoView({ block: 'nearest' });
  }

  function open() {
    if (isOpen) return;
    isOpen = true;
    menu.hidden = false;
    menu.classList.remove('align-right');
    if (menu.getBoundingClientRect().right > window.innerWidth - 12) {
      menu.classList.add('align-right');
    }
    button.setAttribute('aria-expanded', 'true');
    focusOption(options.findIndex((option) => option.value === selected));
  }

  function close({ toButton = false } = {}) {
    if (!isOpen) return;
    isOpen = false;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    for (const node of menu.children) node.classList.remove('is-active');
    if (toButton) button.focus();
  }

  function choose(value) {
    selected = value;
    paint();
    close({ toButton: true });
    onChange(selected);
  }

  button.addEventListener('click', () => {
    if (isOpen) close({ toButton: true });
    else open();
  });

  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    open();
    const nodes = [...menu.children];
    const position = nodes.indexOf(document.activeElement);
    focusOption(event.key === 'ArrowDown' ? position + 1 : position - 1);
  });

  menu.addEventListener('keydown', (event) => {
    const nodes = [...menu.children];
    const position = nodes.indexOf(document.activeElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusOption(position + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusOption(position - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusOption(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusOption(nodes.length - 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close({ toButton: true });
    } else if (event.key === 'Tab') {
      close();
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (document.activeElement?.classList.contains('dropdown-option')) document.activeElement.click();
    }
  });

  document.addEventListener('click', (event) => {
    if (isOpen && !root.contains(event.target)) close();
  });

  return {
    setOptions(list, value = '') {
      options = list;
      selected = list.some((option) => option.value === value) ? value : '';
      paint();
    },
    reset() {
      selected = '';
      paint();
    },
  };
}

const companyDropdown = createDropdown(document.querySelector('[data-dropdown="company"]'), (value) => {
  state.company = value;
  syncUrl();
  syncControls();
  load({ reset: true });
});

const teamDropdown = createDropdown(document.querySelector('[data-dropdown="team"]'), (value) => {
  state.department = value;
  syncUrl();
  syncControls();
  load({ reset: true });
});

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
  });
}

function initials(name) {
  return String(name)
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0] ?? '')
    .join('')
    .toUpperCase();
}

function timeAgo(value) {
  if (!value) return '';
  const then = new Date(value).getTime();
  if (Number.isNaN(then)) return '';
  const days = Math.floor((Date.now() - then) / 86_400_000);
  if (days <= 0) return 'Today';
  if (days === 1) return '1 day ago';
  if (days < 30) return `${days} days ago`;
  const months = Math.floor(days / 30);
  return months === 1 ? '1 month ago' : `${months} months ago`;
}

function logo(company) {
  if (company.logo) {
    return `<img class="job-logo" src="${escapeHtml(company.logo)}" alt="" width="24" height="24" loading="lazy" decoding="async" />`;
  }
  return `<span class="monogram" aria-hidden="true">${escapeHtml(initials(company.name))}</span>`;
}

function jobItem(job) {
  jobCache.set(job.id, job);

  const item = document.createElement('li');
  item.className = 'job';
  item.dataset.id = job.id;

  const meta = [escapeHtml(job.company.name)];
  if (job.department) meta.push(escapeHtml(job.department));

  const isSaved = saved.has(job.id);
  const isApplied = applied.has(job.id);
  const saveLabel = isSaved ? `Remove saved role: ${job.title}` : `Save role: ${job.title}`;
  const url = escapeHtml(job.url);

  item.innerHTML = `
    <div class="job-card">
      ${logo(job.company)}
      <div class="job-body">
        <a class="job-title" href="${url}" target="_blank" rel="noopener noreferrer">${escapeHtml(job.title)}</a>
        <span class="job-meta">${meta.join('<span class="sep">·</span>')}</span>
        <div class="job-foot">
          <span class="job-remote">Worldwide</span>
          <time>${escapeHtml(timeAgo(job.postedAt))}</time>
        </div>
      </div>
      <div class="job-actions">
        <label class="job-applied">
          <input type="checkbox" ${isApplied ? 'checked' : ''} />
          <span>Applied</span>
        </label>
        <button
          class="job-save"
          type="button"
          aria-pressed="${isSaved}"
          aria-label="${escapeHtml(saveLabel)}"
          title="${escapeHtml(saveLabel)}"
        >
          <svg viewBox="0 0 20 20" fill="none" aria-hidden="true">
            <path d="M5 3.2h10v13.6l-5-3.5-5 3.5V3.2Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
          </svg>
        </button>
        <a class="btn job-apply" href="${url}" target="_blank" rel="noopener noreferrer">Apply</a>
      </div>
    </div>`;

  const saveButton = item.querySelector('.job-save');
  saveButton.addEventListener('click', () => toggleSaved(job.id));

  const appliedBox = item.querySelector('.job-applied input');
  appliedBox.addEventListener('change', () => setApplied(job.id, appliedBox.checked));

  return item;
}

// The same role can show in the main list and in the sidebar. Paint every
// copy from one place so the save button and the Applied box always agree.
function syncCards(id) {
  const isSaved = saved.has(id);
  const isApplied = applied.has(id);
  const title = jobCache.get(id)?.title ?? '';
  const saveLabel = isSaved ? `Remove saved role: ${title}` : `Save role: ${title}`;

  for (const card of document.querySelectorAll(`.job[data-id="${CSS.escape(id)}"]`)) {
    const button = card.querySelector('.job-save');
    if (button) {
      button.setAttribute('aria-pressed', String(isSaved));
      button.setAttribute('aria-label', saveLabel);
      button.setAttribute('title', saveLabel);
    }
    const box = card.querySelector('.job-applied input');
    if (box) box.checked = isApplied;
  }
}

function toggleSaved(id) {
  const nextSaved = !saved.has(id);
  if (nextSaved) saved.add(id);
  else saved.delete(id);
  writeIds(SAVED_KEY, saved);

  syncCards(id);
  updateSaved();
  renderSide('saved');

  if (savedOnly) load({ reset: true });
}

function setApplied(id, value) {
  if (value) applied.add(id);
  else applied.delete(id);
  writeIds(APPLIED_KEY, applied);

  syncCards(id);
  updateApplied();
  renderSide('applied');
}

function updateSaved() {
  savedCount.textContent = String(saved.size);
  sideSavedCount.textContent = String(saved.size);
  savedToggle.hidden = saved.size === 0 && !savedOnly;
  savedToggle.setAttribute('aria-pressed', String(savedOnly));
  updateBadge();
}

function updateApplied() {
  sideAppliedCount.textContent = String(applied.size);
  updateBadge();
}

/* Profile: the Google account saved when you sign in on the home page. */
function readUser() {
  try {
    const user = JSON.parse(localStorage.getItem(USER_KEY) ?? 'null');
    return user && typeof user.name === 'string' ? user : null;
  } catch {
    return null;
  }
}

function renderProfile() {
  const user = readUser();

  if (!user) {
    profileAvatar.hidden = true;
    profileInitials.hidden = false;
    profileInitials.textContent = '?';
    profileName.textContent = 'Not signed in';
    profileEmail.textContent = 'Sign in with Google';
    profileAction.textContent = 'Sign in';
    return;
  }

  profileName.textContent = user.name;
  profileEmail.textContent = user.email ?? '';
  profileAction.textContent = 'Sign out';

  if (user.picture) {
    profileAvatar.src = user.picture;
    profileAvatar.referrerPolicy = 'no-referrer';
    profileAvatar.hidden = false;
    profileInitials.hidden = true;
  } else {
    profileAvatar.hidden = true;
    profileInitials.hidden = false;
    profileInitials.textContent = initials(user.name);
  }
}

profileAction.addEventListener('click', () => {
  if (!readUser()) {
    window.location.href = '/';
    return;
  }
  try {
    localStorage.removeItem(USER_KEY);
  } catch {
    // A private window may refuse storage. The page still works.
  }
  renderProfile();
});

window.addEventListener('storage', (event) => {
  if (event.key === USER_KEY) renderProfile();
});

function updateBadge() {
  const total = saved.size + applied.size;
  sideBadge.textContent = String(total);
  sideBadge.hidden = total === 0;
}

/* A compact rail row: the whole row opens the role, the x removes the mark. */
function sideItem(job, kind) {
  jobCache.set(job.id, job);

  const item = document.createElement('li');
  item.className = 'side-job';
  item.dataset.id = job.id;

  const removeLabel =
    kind === 'saved'
      ? `Remove saved role: ${job.title}`
      : `Remove applied mark: ${job.title}`;

  item.innerHTML = `
    <a class="side-link" href="${escapeHtml(job.url)}" target="_blank" rel="noopener noreferrer">
      ${logo(job.company)}
      <span class="side-body">
        <span class="side-title">${escapeHtml(job.title)}</span>
        <span class="side-meta">${escapeHtml(job.company.name)}</span>
      </span>
    </a>
    <button class="side-remove" type="button" aria-label="${escapeHtml(removeLabel)}" title="${escapeHtml(removeLabel)}">
      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 3.5l9 9m0-9-9 9" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" /></svg>
    </button>`;

  item.querySelector('.side-link').addEventListener('click', () => closeSide({ restoreFocus: false }));
  item.querySelector('.side-remove').addEventListener('click', () => {
    if (kind === 'saved') toggleSaved(job.id);
    else setApplied(job.id, false);
  });

  return item;
}

/* The rail slides out on phones. */
function openSide() {
  document.body.classList.add('side-open');
  sideToggle.setAttribute('aria-expanded', 'true');
  window.setTimeout(() => sideClose.focus({ preventScroll: true }), 0);
}

function closeSide({ restoreFocus = true } = {}) {
  if (!document.body.classList.contains('side-open')) return;
  document.body.classList.remove('side-open');
  sideToggle.setAttribute('aria-expanded', 'false');
  if (restoreFocus) sideToggle.focus({ preventScroll: true });
}

sideToggle.addEventListener('click', openSide);
sideClose.addEventListener('click', () => closeSide());
sideVeil.addEventListener('click', () => closeSide());

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeSide();
});

const wideScreen = window.matchMedia('(min-width: 961px)');
wideScreen.addEventListener('change', (event) => {
  if (event.matches) closeSide({ restoreFocus: false });
});

const sides = {
  saved: {
    ids: () => [...saved],
    list: sideSavedList,
    empty: sideSavedEmpty,
    pager: sideSavedPager,
    prev: sideSavedPrev,
    next: sideSavedNext,
    status: sideSavedStatus,
    emptyText: 'No saved roles yet.',
    page: 0,
    token: 0,
  },
  applied: {
    ids: () => [...applied],
    list: sideAppliedList,
    empty: sideAppliedEmpty,
    pager: sideAppliedPager,
    prev: sideAppliedPrev,
    next: sideAppliedNext,
    status: sideAppliedStatus,
    emptyText: 'No applied roles yet.',
    page: 0,
    token: 0,
  },
};

async function ensureJobs(ids) {
  const missing = ids.filter((id) => !jobCache.has(id));
  try {
    for (let index = 0; index < missing.length; index += 40) {
      const chunk = missing.slice(index, index + 40);
      const response = await fetch(`/api/jobs?ids=${chunk.map(encodeURIComponent).join(',')}&limit=40`);
      if (!response.ok) throw new Error('jobs request failed');
      const data = await response.json();
      for (const job of data.jobs) jobCache.set(job.id, job);
    }
    return true;
  } catch {
    return false;
  }
}

function paintSide(side, name, ids) {
  side.list.innerHTML = '';
  for (const id of ids) {
    const job = jobCache.get(id);
    if (job) side.list.append(sideItem(job, name));
  }
}

async function renderSide(name) {
  const side = sides[name];
  const ids = side.ids();
  const pages = Math.max(1, Math.ceil(ids.length / SIDE_PAGE));
  side.page = Math.min(side.page, pages - 1);

  side.empty.textContent = side.emptyText;
  side.empty.hidden = ids.length > 0;
  side.pager.hidden = ids.length <= SIDE_PAGE;
  side.status.textContent = `Page ${side.page + 1} of ${pages}`;
  side.prev.disabled = side.page <= 0;
  side.next.disabled = side.page >= pages - 1;

  const pageIds = ids.slice(side.page * SIDE_PAGE, (side.page + 1) * SIDE_PAGE);
  const token = (side.token += 1);
  side.list.innerHTML = '';

  if (pageIds.length === 0) return;

  if (pageIds.every((id) => jobCache.has(id))) {
    paintSide(side, name, pageIds);
    return;
  }

  side.list.innerHTML = '<li class="side-loading">Loading…</li>';
  const ok = await ensureJobs(pageIds);
  if (token !== side.token) return;

  if (!ok) {
    side.list.innerHTML = '';
    side.empty.textContent = 'Could not load.';
    side.empty.hidden = false;
    return;
  }

  paintSide(side, name, pageIds);
}

function skeletons(count) {
  jobsList.innerHTML = '';
  for (let index = 0; index < count; index += 1) {
    const node = document.createElement('li');
    node.className = 'skeleton';
    node.innerHTML = `<span class="b tile"></span><span><span class="b line" style="display:block;width:58%"></span><span class="b line short" style="display:block"></span></span>`;
    jobsList.append(node);
  }
}

function syncUrl() {
  const next = new URLSearchParams();
  if (state.q) next.set('q', state.q);
  if (state.company) next.set('company', state.company);
  if (state.department) next.set('department', state.department);
  if (state.source) next.set('source', state.source);
  const query = next.toString();
  history.replaceState(null, '', query ? `?${query}` : location.pathname);
}

function syncControls() {
  const active = Boolean(state.q || state.company || state.department || state.source);
  clearButton.hidden = !active;
}

async function loadFilters() {
  const [companiesResponse, teamsResponse] = await Promise.all([
    fetch('/api/companies?limit=50'),
    fetch('/api/teams'),
  ]);

  if (companiesResponse.ok) {
    const data = await companiesResponse.json();
    const items = data.companies
      .map((company) => ({ value: company.id, label: company.name }))
      .sort((a, b) => a.label.localeCompare(b.label));
    companyDropdown.setOptions([{ value: '', label: 'All companies' }, ...items], state.company);
  }

  if (teamsResponse.ok) {
    const data = await teamsResponse.json();
    const items = data.teams.map((team) => ({ value: team.name, label: team.name }));
    teamDropdown.setOptions([{ value: '', label: 'All teams' }, ...items], state.department);
  }
}

async function load({ reset = false } = {}) {
  if (state.loading) return;
  state.loading = true;

  if (reset) {
    state.offset = 0;
    jobsList.innerHTML = '';
    moreBox.hidden = true;
    emptyBox.hidden = true;
    skeletons(5);
  }

  const query = new URLSearchParams({
    limit: String(LIMIT),
    offset: String(state.offset),
  });
  if (state.q) query.set('q', state.q);
  if (state.company) query.set('company', state.company);
  if (state.department) query.set('department', state.department);
  if (state.source) query.set('source', state.source);
  if (savedOnly && saved.size > 0) query.set('ids', [...saved].slice(0, 40).join(','));

  try {
    const response = await fetch(`/api/jobs?${query.toString()}`);
    if (!response.ok) throw new Error('jobs request failed');
    const data = await response.json();

    if (reset) jobsList.innerHTML = '';

    for (const job of data.jobs) jobsList.append(jobItem(job));
    state.offset += data.jobs.length;

    countLabel.innerHTML = data.total
      ? `<strong>${data.total.toLocaleString()}</strong> ${data.total === 1 ? 'role' : 'roles'}`
      : 'No roles';

    emptyBox.hidden = data.jobs.length > 0;
    moreBox.hidden = data.next === null;

    if (reset && data.total === 0) countLabel.textContent = 'No roles match those filters';
  } catch {
    if (reset) jobsList.innerHTML = '';
    countLabel.textContent = 'The board could not load. Try again in a moment.';
    moreBox.hidden = true;
  } finally {
    state.loading = false;
  }
}

let searchTimer;
searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.q = searchInput.value.trim();
    syncUrl();
    syncControls();
    load({ reset: true });
  }, 250);
});

sideSavedPrev.addEventListener('click', () => {
  sides.saved.page -= 1;
  renderSide('saved');
});

sideSavedNext.addEventListener('click', () => {
  sides.saved.page += 1;
  renderSide('saved');
});

sideAppliedPrev.addEventListener('click', () => {
  sides.applied.page -= 1;
  renderSide('applied');
});

sideAppliedNext.addEventListener('click', () => {
  sides.applied.page += 1;
  renderSide('applied');
});

savedToggle.addEventListener('click', () => {
  savedOnly = !savedOnly;
  updateSaved();
  load({ reset: true });
});

clearButton.addEventListener('click', () => {
  state.q = '';
  state.company = '';
  state.department = '';
  state.source = '';
  savedOnly = false;
  searchInput.value = '';
  companyDropdown.reset();
  teamDropdown.reset();
  updateSaved();
  syncUrl();
  syncControls();
  load({ reset: true });
});

moreButton.addEventListener('click', () => {
  load();
});

syncControls();
updateSaved();
updateApplied();
renderProfile();
skeletons(5);
load({ reset: true });
loadFilters();
renderSide('saved');
renderSide('applied');

fetch('/api/stats')
  .then((response) => (response.ok ? response.json() : null))
  .then((data) => {
    if (!data) return;
    updatedLabel.textContent = data.updatedAt
      ? `Updated ${timeAgo(data.updatedAt)}`
      : 'Not read yet';
  })
  .catch(() => {});
