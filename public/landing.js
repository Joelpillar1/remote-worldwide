const $ = (selector) => document.querySelector(selector);

const menuButton = $('#menu-button');
const menu = $('#lp-menu');

function setMenu(open) {
  menu.hidden = !open;
  menuButton.setAttribute('aria-expanded', String(open));
  menuButton.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
}

menuButton.addEventListener('click', () => {
  setMenu(menu.hidden);
});

document.addEventListener('click', (event) => {
  if (menu.hidden) return;
  if (!event.target.closest('.lp-header-inner')) setMenu(false);
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !menu.hidden) {
    setMenu(false);
    menuButton.focus();
  }
});

menu.addEventListener('click', (event) => {
  if (event.target.closest('a')) setMenu(false);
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

async function getJSON(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path} failed`);
  return response.json();
}

function logoImage(company, size) {
  if (company.logo) {
    return `<img src="${escapeHtml(company.logo)}" alt="" width="${size}" height="${size}" loading="lazy" decoding="async" />`;
  }
  return '';
}

/* companies strip */

async function allCompanies() {
  const companies = [];
  let offset = 0;

  for (;;) {
    const data = await getJSON(`/api/companies?limit=50&offset=${offset}`);
    if (!data.companies.length) break;
    companies.push(...data.companies);
    offset += data.companies.length;
    if (data.next === null) break;
  }

  return companies;
}

function logoItem(company, copy) {
  const item = document.createElement('li');
  const link = document.createElement('a');
  link.href = `/dashboard?company=${encodeURIComponent(company.id)}`;
  link.setAttribute('aria-label', `${company.name} roles`);
  link.innerHTML = company.logo
    ? logoImage(company, 26)
    : `<span class="monogram" aria-hidden="true">${escapeHtml(initials(company.name))}</span>`;
  if (copy) {
    item.setAttribute('aria-hidden', 'true');
    link.tabIndex = -1;
  }
  item.append(link);
  return item;
}

async function fillLogos() {
  const track = $('#logo-track');
  try {
    const companies = (await allCompanies()).filter((company) => company.logo);
    if (!companies.length) return;
    const copies = companies.length < 10 ? 4 : 2;
    const fragment = document.createDocumentFragment();
    for (let copy = 0; copy < copies; copy += 1) {
      for (const company of companies) fragment.append(logoItem(company, copy > 0));
    }
    track.replaceChildren(fragment);
    track.style.setProperty('--marquee-duration', `${Math.max(36, companies.length * 2.4)}s`);
  } catch {
    track.replaceChildren();
  }
}

/* stats */

async function fillStats() {
  try {
    const data = await getJSON('/api/stats');
    const roles = data.jobs.toLocaleString();
    $('#stat-jobs').textContent = roles;
    $('#stat-companies').textContent = data.companies.toLocaleString();
    $('#live-roles').textContent = `${roles} roles live`;
    $('#live-companies').textContent = `${data.companies.toLocaleString()} companies`;
  } catch {
    // The static numbers in the markup stay.
  }
}

/* fresh roles and picks */

function seatItem(job) {
  const item = document.createElement('li');
  item.className = 'lp-seat';
  const meta = [job.company.name];
  if (job.department) meta.push(job.department);
  const seen = timeAgo(job.postedAt);
  if (seen) meta.push(seen);

  item.innerHTML = `
    <span class="lp-seat-tag">Open · Worldwide</span>
    <a class="lp-seat-link" href="${escapeHtml(job.url)}" target="_blank" rel="noopener noreferrer">
      <span class="lp-seat-logo${job.company.logo ? '' : ' is-mono'}">${
        job.company.logo ? logoImage(job.company, 30) : escapeHtml(initials(job.company.name))
      }</span>
      <span class="lp-seat-body">
        <span class="lp-seat-title">${escapeHtml(job.title)}</span>
        <span class="lp-seat-meta">${meta.map(escapeHtml).join(' · ')}</span>
      </span>
      <span class="lp-round-arrow" aria-hidden="true">
        <svg viewBox="0 0 16 16" fill="none"><path d="M2.5 8h10M8.5 3.5 13 8l-4.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" /></svg>
      </span>
    </a>`;
  return item;
}

function pickItem(job) {
  const item = document.createElement('li');
  item.className = 'lp-pick';
  const meta = [job.company.name];
  if (job.department) meta.push(job.department);

  item.innerHTML = `
    <a href="${escapeHtml(job.url)}" target="_blank" rel="noopener noreferrer">
      <span class="lp-pick-logo${job.company.logo ? '' : ' is-mono'}">${
        job.company.logo ? logoImage(job.company, 24) : escapeHtml(initials(job.company.name))
      }</span>
      <span class="lp-pick-body">
        <span class="lp-pick-title">${escapeHtml(job.title)}</span>
        <span class="lp-pick-meta">${meta.map(escapeHtml).join(' · ')}</span>
      </span>
      <span class="lp-pick-side">
        ${escapeHtml(timeAgo(job.postedAt))}
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 8h10M8.5 3.5 13 8l-4.5 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
      </span>
    </a>`;
  return item;
}

function fallbackSeats() {
  const list = $('#seat-list');
  list.innerHTML = `
    <li class="lp-seat">
      <span class="lp-seat-tag">Board</span>
      <a class="lp-seat-link" href="/dashboard">
        <span class="lp-seat-logo is-mono" aria-hidden="true">—</span>
        <span class="lp-seat-body">
          <span class="lp-seat-title">Open the full board</span>
          <span class="lp-seat-meta">The roles could not load here. The board has them.</span>
        </span>
        <span class="lp-round-arrow" aria-hidden="true">
          <svg viewBox="0 0 16 16" fill="none"><path d="M2.5 8h10M8.5 3.5 13 8l-4.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" /></svg>
        </span>
      </a>
    </li>`;
}

const PICK_PAGE = 25;
let pickOffset = 0;
let pickTotal = 0;
let pickLoading = false;
let pickDone = false;
let pickObserver = null;

function setPickStatus(text) {
  const status = $('#pick-status');
  if (status) status.textContent = text;
}

function appendPicks(jobs) {
  const list = $('#pick-list');
  if (!list || !jobs.length) return;
  const fragment = document.createDocumentFragment();
  for (const job of jobs) fragment.append(pickItem(job));
  list.append(fragment);
}

function endPicks() {
  pickDone = true;
  if (pickObserver) {
    pickObserver.disconnect();
    pickObserver = null;
  }
  setPickStatus(
    pickOffset > 0 ? `All ${pickTotal.toLocaleString()} ${pickTotal === 1 ? 'role' : 'roles'} on the board are listed here.` : '',
  );
}

async function loadMorePicks() {
  if (pickLoading || pickDone) return;
  pickLoading = true;
  setPickStatus('Reading more roles…');
  const offset = pickOffset;
  try {
    const data = await getJSON(`/api/jobs?limit=${PICK_PAGE}&offset=${offset}`);
    const jobs = data.jobs ?? [];
    if (!jobs.length) {
      endPicks();
      return;
    }
    appendPicks(jobs);
    pickOffset = offset + jobs.length;
    if (typeof data.total === 'number') pickTotal = data.total;
    if (data.next === null) endPicks();
    else setPickStatus('');
  } catch {
    pickDone = true;
    if (pickObserver) {
      pickObserver.disconnect();
      pickObserver = null;
    }
    setPickStatus('More roles could not load here. The full board has them.');
  } finally {
    pickLoading = false;
  }
}

function watchPicks() {
  const sentinel = $('#pick-sentinel');
  if (!sentinel || typeof IntersectionObserver === 'undefined') return;
  if (pickObserver) pickObserver.disconnect();
  pickObserver = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMorePicks();
    },
    { rootMargin: '600px 0px' },
  );
  pickObserver.observe(sentinel);
}

async function fillRoles() {
  try {
    const data = await getJSON(`/api/jobs?limit=${PICK_PAGE}`);
    const jobs = data.jobs ?? [];
    if (!jobs.length) throw new Error('no jobs');
    $('#seat-list').replaceChildren(...jobs.slice(0, 3).map(seatItem));
    appendPicks(jobs.slice(3));
    pickOffset = jobs.length;
    pickTotal = typeof data.total === 'number' ? data.total : jobs.length;
    if (data.next === null) endPicks();
    else watchPicks();
  } catch {
    fallbackSeats();
    setPickStatus('The roles could not load here. The board has them.');
  }
}

/* teams */

const TINTS = [
  ['#dbeafe', '#fde3d0'],
  ['#dcf0e2', '#e3ddf8'],
  ['#fde3d3', '#d9e6fb'],
  ['#e6e0f8', '#fbead9'],
  ['#d9eaf8', '#f0e4da'],
  ['#e2f0dd', '#dbe3f8'],
];

function teamCard(team, logos, index) {
  const [tintA, tintB] = TINTS[index % TINTS.length];
  const tiles = logos.slice(0, 3).map((company) => {
    return company.logo
      ? `<span class="lp-tile">${logoImage(company, 34)}</span>`
      : `<span class="lp-tile monogram" aria-hidden="true">${escapeHtml(initials(company.name))}</span>`;
  });

  const item = document.createElement('li');
  item.className = 'lp-team-card';
  item.innerHTML = `
    <a href="/dashboard?department=${encodeURIComponent(team.name)}" style="--tint-a:${tintA};--tint-b:${tintB}">
      <span class="lp-collage" aria-hidden="true">${tiles.join('')}</span>
      <span class="lp-team-name">${escapeHtml(team.name)}</span>
      <span class="lp-team-foot">
        <span>${team.jobs.toLocaleString()} ${team.jobs === 1 ? 'role' : 'roles'}</span>
        <span class="lp-round-arrow" aria-hidden="true">
          <svg viewBox="0 0 16 16" fill="none"><path d="M4 12 12 4M6 4h6v6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" /></svg>
        </span>
      </span>
    </a>`;
  return item;
}

async function fillTeams() {
  const section = $('#teams');
  try {
    const [teamsData, jobsData, companiesData] = await Promise.all([
      getJSON('/api/teams'),
      getJSON('/api/jobs?limit=50'),
      getJSON('/api/companies?limit=50'),
    ]);
    const jobs = jobsData.jobs ?? [];
    const teams = (teamsData.teams ?? []).filter((team) => team.jobs > 1).slice(0, 6);
    if (!teams.length) throw new Error('no teams');

    const pool = (companiesData.companies ?? []).filter((company) => company.logo);

    const cards = teams.map((team, index) => {
      const own = [];
      const ownLogos = new Set();
      for (const job of jobs) {
        const name = (job.department ?? '').toLowerCase();
        if (name !== team.name.toLowerCase()) continue;
        if (!job.company.logo || ownLogos.has(job.company.logo)) continue;
        ownLogos.add(job.company.logo);
        own.push(job.company);
      }
      for (const company of pool) {
        if (own.length >= 3) break;
        if (ownLogos.has(company.logo)) continue;
        ownLogos.add(company.logo);
        own.push(company);
      }
      return teamCard(team, own, index);
    });

    $('#team-track').replaceChildren(...cards);
  } catch {
    section.hidden = true;
  }
}

fillLogos();
fillStats();
fillRoles();
fillTeams();

/* The picks keep loading while the page scrolls down. */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && pickOffset > 0 && !pickDone) watchPicks();
});
