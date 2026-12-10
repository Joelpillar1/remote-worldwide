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
  saveButton.addEventListener('click', () => {
    const nextSaved = !saved.has(job.id);
    if (nextSaved) saved.add(job.id);
    else saved.delete(job.id);
    writeIds(SAVED_KEY, saved);

    const nextLabel = nextSaved ? `Remove saved role: ${job.title}` : `Save role: ${job.title}`;
    saveButton.setAttribute('aria-pressed', String(nextSaved));
    saveButton.setAttribute('aria-label', nextLabel);
    saveButton.setAttribute('title', nextLabel);
    updateSaved();
    renderSidebar();

    if (savedOnly && !nextSaved) load({ reset: true });
  });

  const appliedBox = item.querySelector('.job-applied input');
  appliedBox.addEventListener('change', () => {
    if (appliedBox.checked) applied.add(job.id);
    else applied.delete(job.id);
    writeIds(APPLIED_KEY, applied);
    updateApplied();
    renderSidebar();
  });

  return item;
}

function updateSaved() {
  savedCount.textContent = String(saved.size);
  sideSavedCount.textContent = String(saved.size);
  savedToggle.hidden = saved.size === 0 && !savedOnly;
  savedToggle.setAttribute('aria-pressed', String(savedOnly));
}

function updateApplied() {
  sideAppliedCount.textContent = String(applied.size);
}

async function renderSidebar() {
  async function fill(list, emptyEl, ids) {
    list.innerHTML = '';
    if (ids.length === 0) {
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;
    try {
      const response = await fetch(`/api/jobs?ids=${ids.slice(0, 40).join(',')}&limit=40`);
      if (!response.ok) throw new Error('jobs request failed');
      const data = await response.json();
      for (const job of data.jobs) list.append(jobItem(job));
    } catch {
      emptyEl.hidden = false;
      emptyEl.textContent = 'Could not load.';
    }
  }

  await Promise.all([
    fill(sideSavedList, sideSavedEmpty, [...saved]),
    fill(sideAppliedList, sideAppliedEmpty, [...applied]),
  ]);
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
skeletons(5);
load({ reset: true });
loadFilters();
renderSidebar();

fetch('/api/stats')
  .then((response) => (response.ok ? response.json() : null))
  .then((data) => {
    if (!data) return;
    updatedLabel.textContent = data.updatedAt
      ? `Updated ${timeAgo(data.updatedAt)}`
      : 'Not read yet';
  })
  .catch(() => {});
