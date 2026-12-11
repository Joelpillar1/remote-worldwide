import { initSignin, openSignin } from './auth.js';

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

/* companies strip: the list in the markup scrolls, a second copy makes the loop seamless */

function fillLogos() {
  const track = $('#logo-track');
  if (!track) return;
  const items = [...track.children];
  if (items.length < 2) return;

  const fragment = document.createDocumentFragment();
  for (const item of items) {
    const copy = item.cloneNode(true);
    copy.setAttribute('aria-hidden', 'true');
    const link = copy.querySelector('a');
    if (link) link.tabIndex = -1;
    fragment.append(copy);
  }
  track.append(fragment);
  track.style.setProperty('--marquee-duration', `${Math.max(46, Math.round(items.length * 2.4))}s`);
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

/* fresh roles */

const FRESH_COUNT = 10;

/** A role card with the company blurred out: title, salary and place only. */
function freshCard(role, index) {
  const item = document.createElement('li');
  item.className = 'lp-fresh-item';
  item.style.setProperty('--fresh-tint', String(index % 5));
  item.innerHTML = `
    <button class="lp-fresh" type="button" aria-label="${escapeHtml(role.title)}. Sign in to see the company.">
      <span class="lp-fresh-logo" aria-hidden="true"></span>
      <span class="lp-fresh-body">
        <span class="lp-fresh-company" aria-hidden="true"></span>
        <span class="lp-fresh-title">${escapeHtml(role.title)}</span>
        <span class="lp-fresh-meta">
          ${role.salary ? `<span class="lp-fresh-salary">${escapeHtml(role.salary)}</span>` : ''}
          <span class="lp-fresh-remote">Remote · Worldwide</span>
        </span>
      </span>
      <span class="visually-hidden">Company hidden</span>
    </button>`;
  return item;
}

async function fillFresh() {
  const list = $('#fresh-list');
  if (!list) return;
  try {
    const data = await getJSON('/fresh.json');
    const roles = (data.roles ?? []).slice(0, FRESH_COUNT);
    if (!roles.length) throw new Error('no roles');
    list.replaceChildren(...roles.map(freshCard));
  } catch {
    const section = $('#fresh');
    if (section) section.hidden = true;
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
fillFresh();
fillTeams();
initSignin();

/* Every fresh role opens the Google sign-in modal. */
document.addEventListener('click', (event) => {
  if (event.target.closest('#fresh-list .lp-fresh')) openSignin();
});
