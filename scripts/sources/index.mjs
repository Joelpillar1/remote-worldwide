/**
 * One adapter per applicant tracking system.
 * Each returns jobs as:
 *   { id, title, locations: string[], url, department, employmentType, postedAt, salary }
 *
 * salary is the pay the company publishes, short, such as "$120K – $160K".
 * It is null when the company publishes no pay.
 *
 * An adapter may also offer fetchSalary(slug, job) for a source that sends pay
 * only on the job page, not in the list.
 */
import { payFromAshby, payFromRange, payFromSmartRecruiters, payFromText } from '../lib/pay.mjs';

const UA = 'RemoteWorldwideBot/1.0 (+https://remote-worldwide.remote-worldwide.workers.dev)';

async function getJson(url) {
  const response = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText} for ${url}`);
  }
  return response.json();
}

/** Rippling sends pay and a posted date only on the job page. */
async function ripplingJob(slug, id) {
  return getJson(
    `https://ats.rippling.com/api/v1/board/${encodeURIComponent(slug)}/jobs/${encodeURIComponent(id)}`,
  );
}

/** Rippling's pay list: [{ location, currency, frequency, rangeStart, rangeEnd }]. */
function ripplingPay(details, locations) {
  const list = Array.isArray(details) ? details : [];
  if (list.length === 0) return null;
  const pay =
    list.find((entry) => locations.some((place) => place === entry.location)) ?? list[0];
  const min = Number(pay.rangeStart ?? 0);
  const max = Number(pay.rangeEnd ?? 0);
  if (!min && !max) return null;
  return { min, max, currency: pay.currency ?? 'USD', interval: pay.frequency ?? 'YEAR' };
}

/** Read the JobPosting block that a Career Page job page puts in its head. */
function careersPagePosting(html) {
  const scripts = String(html).matchAll(
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  );
  for (const match of scripts) {
    try {
      const data = JSON.parse(match[1].trim());
      const items = Array.isArray(data) ? data : [data];
      const posting = items.find((item) => /JobPosting/i.test(String(item?.['@type'] ?? '')));
      if (posting) return posting;
    } catch {
      // A broken block is skipped.
    }
  }
  return null;
}

const CAREERS_PAGE_TYPES = {
  full_time: 'Full-time',
  part_time: 'Part-time',
  contract: 'Contract',
  internship: 'Internship',
  temporary: 'Temporary',
  freelance: 'Freelance',
};

function careersPageType(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  const key = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!key) return null;
  return (
    CAREERS_PAGE_TYPES[key] ??
    key.replace(/_/g, ' ').replace(/^[a-z]/, (letter) => letter.toUpperCase())
  );
}

const CAREERS_PAGE_CURRENCY = {
  'us dollar': 'USD',
  'united states dollar': 'USD',
  euro: 'EUR',
  'british pound': 'GBP',
  'pound sterling': 'GBP',
  'canadian dollar': 'CAD',
  'australian dollar': 'AUD',
  'singapore dollar': 'SGD',
  'indian rupee': 'INR',
  'brazilian real': 'BRL',
  'polish zloty': 'PLN',
  'swiss franc': 'CHF',
};

/** The pay line above the job text, such as "$ 25,000.00 - 65,000.00 (US Dollar)". */
function careersPageSalary(html) {
  const block = String(html).match(/<!--\s*Salary\s*-->([\s\S]{0,400}?)<\/p>/i);
  if (!block) return '';
  let text = block[1]
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  // A currency name becomes its code, and a one-sign range gets a sign on both ends.
  const named = text.match(/\(([^)]+)\)/);
  const code = named ? CAREERS_PAGE_CURRENCY[named[1].trim().toLowerCase()] : null;
  if (named) text = text.replace(named[0], '').trim();
  const sign = text.match(/[$€£₹]/)?.[0];
  const range = sign
    ? text.match(/^[$€£₹]\s*([\d,.]+)\s*(?:-|–|—)\s*(?:[$€£₹]\s*)?([\d,.]+)/)
    : text.match(/^([\d,.]+)\s*(?:-|–|—)\s*(?:[$€£₹]\s*)?([\d,.]+)/);
  if (range) {
    const money = sign ? `${sign}${range[1]} – ${sign}${range[2]}` : `${range[1]} – ${range[2]}`;
    text = `${money} ${code ?? ''}`.trim();
  } else if (code && !/[$€£₹]/.test(text)) {
    text = `${text} ${code}`;
  }
  return text;
}

async function careersPageHtml(slug, hash) {
  const url = `https://careers-page.com/${encodeURIComponent(slug)}/job/${encodeURIComponent(hash)}`;
  const response = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'text/html' },
    redirect: 'follow',
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText} for ${url}`);
  }
  return response.text();
}

/** SmartRecruiters sends a two-letter code, not a country name. */
function countryName(code) {
  if (!code || typeof code !== 'string') return null;
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

export const sources = {
  greenhouse: {
    label: 'Greenhouse',
    async fetchJobs(slug) {
      const data = await getJson(
        `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`,
      );
      return (data.jobs ?? []).map((job) => ({
        id: `gh:${job.id}`,
        title: job.title,
        locations: String(job.location?.name ?? '')
          .split(';')
          .map((part) => part.trim())
          .filter(Boolean),
        url: job.absolute_url,
        department: job.departments?.[0]?.name ?? null,
        employmentType: null,
        postedAt: job.updated_at ?? job.first_published ?? null,
        // Greenhouse sends no pay field, so read the job page text.
        salary: payFromText(`${job.title} ${job.content ?? ''}`),
      }));
    },
  },

  lever: {
    label: 'Lever',
    async fetchJobs(slug) {
      const data = await getJson(
        `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`,
      );
      return (data ?? []).map((job) => ({
        id: `lever:${job.id}`,
        title: job.text,
        locations: (job.categories?.allLocations ?? [job.categories?.location])
          .filter(Boolean)
          .map((part) => String(part).trim()),
        url: job.hostedUrl,
        department: job.categories?.department ?? job.categories?.team ?? null,
        employmentType: job.categories?.commitment ?? null,
        postedAt: job.createdAt ? new Date(job.createdAt).toISOString() : null,
        salary:
          payFromRange(job.salaryRange) ||
          payFromText(`${job.descriptionPlain ?? ''} ${job.additionalPlain ?? ''}`),
      }));
    },
  },

  ashby: {
    label: 'Ashby',
    async fetchJobs(slug) {
      const data = await getJson(
        `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`,
      );
      return (data.jobs ?? [])
        .filter((job) => job.isListed !== false)
        .map((job) => ({
          id: `ashby:${job.id}`,
          title: job.title,
          locations: [job.location, ...(job.secondaryLocations ?? [])]
            .filter((part) => typeof part === 'string' && part.trim() !== '')
            .map((part) => part.trim()),
          url: job.jobUrl,
          department: job.department ?? job.team ?? null,
          employmentType: job.employmentType ?? null,
          postedAt: job.publishedAt ?? null,
          salary: payFromAshby(job.compensation) || payFromText(job.descriptionPlain),
        }));
    },
  },

  workable: {
    label: 'Workable',
    async fetchJobs(slug) {
      let data = await getJson(
        `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}?details=true`,
      );
      if (!data.jobs?.length) {
        data = await getJson(
          `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}`,
        );
      }
      return (data.jobs ?? [])
        .filter((job) => job.telecommuting === true || job.remote === true)
        .map((job) => ({
          id: `wk:${job.shortcode ?? job.id}`,
          title: job.title,
          locations: [job.city, job.country].filter(Boolean).map(String),
          url:
            job.url ??
            `https://apply.workable.com/${encodeURIComponent(slug)}/j/${job.shortcode}/`,
          department: job.department ?? null,
          employmentType: job.employment_type ?? null,
          postedAt: job.published_on ?? null,
          salary:
            payFromRange(
              job.salary_from || job.salary_to
                ? {
                    min: job.salary_from,
                    max: job.salary_to,
                    currency: job.salary_currency,
                    interval: job.salary_period,
                  }
                : null,
            ) || payFromText(job.description),
        }));
    },
  },

  rippling: {
    label: 'Rippling',
    async fetchJobs(slug) {
      // The public list, one entry per role. A role open in two cities repeats.
      const jobs = new Map();
      const pageSize = 100;
      for (let page = 0; page < 30; page += 1) {
        const data = await getJson(
          `https://ats.rippling.com/api/v2/board/${encodeURIComponent(slug)}/jobs?page=${page}&pageSize=${pageSize}`,
        );
        const items = data.items ?? [];
        for (const item of items) {
          const places = (item.locations ?? [])
            .map((place) => place.name)
            .filter((name) => typeof name === 'string' && name.trim() !== '');
          const remote = (item.locations ?? []).some(
            (place) => String(place.workplaceType ?? '').toUpperCase() === 'REMOTE',
          );
          const known = jobs.get(item.id);
          if (known) {
            known.locations.push(...places);
            known.remote = known.remote || remote;
            continue;
          }
          jobs.set(item.id, {
            id: `rp:${item.id}`,
            title: String(item.name ?? '').trim(),
            locations: places,
            url: item.url,
            department: item.department?.name ?? null,
            employmentType: null,
            postedAt: null,
            salary: null,
            remote,
          });
        }
        if (items.length === 0 || page + 1 >= (data.totalPages ?? 1)) break;
      }

      // Only a remote role can join the board, so only its page is read for
      // the posted date and the pay. 80 roles a company keeps the run quick.
      const wanted = [...jobs.values()].filter((job) => job.remote).slice(0, 80);
      let cursor = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, wanted.length) }, async () => {
          while (cursor < wanted.length) {
            const job = wanted[cursor];
            cursor += 1;
            const id = job.id.replace(/^rp:/, '');
            const detail = await ripplingJob(slug, id).catch(() => null);
            if (!detail) continue;
            job.postedAt = detail.createdOn ?? null;
            job.employmentType = detail.employmentType?.label ?? null;
            job.department = detail.department?.name ?? job.department;
            const places = (detail.workLocations ?? []).filter(
              (place) => typeof place === 'string' && place.trim() !== '',
            );
            if (places.length > 0) job.locations = places;
            job.salary =
              payFromRange(ripplingPay(detail.payRangeDetails, job.locations)) ||
              payFromText(`${detail.description?.company ?? ''} ${detail.description?.role ?? ''}`);
          }
        }),
      );

      // A role with no place cannot show a remote place, so it is left out.
      return [...jobs.values()]
        .filter((job) => job.locations.length > 0)
        .map(({ remote, ...job }) => job);
    },

    /** Reads the pay from one Rippling job page. */
    async fetchSalary(slug, job) {
      const id = String(job.id ?? '').replace(/^rp:/, '');
      if (!id) return null;
      const detail = await ripplingJob(slug, id).catch(() => null);
      if (!detail) return null;
      return (
        payFromRange(ripplingPay(detail.payRangeDetails, job.locations ?? [])) ||
        payFromText(`${detail.description?.company ?? ''} ${detail.description?.role ?? ''}`)
      );
    },
  },

  careerspage: {
    label: 'Career Page',
    async fetchJobs(slug) {
      // The public list, one entry per role, with the full description inline.
      const jobs = [];
      const pageSize = 100;
      for (let page = 1; page <= 50; page += 1) {
        let data;
        try {
          data = await getJson(
            `https://api.manatal.com/open/v3/career-page/${encodeURIComponent(slug)}/jobs/?page=${page}&page_size=${pageSize}`,
          );
        } catch (error) {
          if (page > 1) break;
          throw error;
        }
        const rows = Array.isArray(data.results) ? data.results : [];
        for (const row of rows) {
          const title = String(row.position_name ?? '').trim();
          const hash = String(row.hash ?? '').trim();
          if (!title || !hash) continue;
          const place = String(row.location_display ?? '').trim();
          const text = `${place} ${title}`;
          // A title that says hybrid or on-site is not a remote role, even when
          // the board marks the role as remote.
          const officeTitle = /\bhybrid\b|\bon-?site\b|\bin-?office\b/i.test(title);
          const remote = row.is_remote === true && !officeTitle;
          const saysRemote = !officeTitle && /(^|[^a-z])remote([^a-z]|$)/i.test(text);
          // A remote role keeps the place the company named, plus the word Remote.
          const locations = place ? [place] : [];
          if ((remote || saysRemote) && !/remote/i.test(place)) locations.push('Remote');
          if (locations.length === 0) continue;
          const remoteish =
            remote || saysRemote || (!officeTitle && /worldwide|anywhere|global/i.test(text));
          jobs.push({
            id: `cp:${row.id ?? hash}`,
            hash,
            title,
            locations,
            url: `https://careers-page.com/${encodeURIComponent(slug)}/job/${hash}`,
            department: null,
            employmentType: careersPageType(row.contract_details),
            postedAt: null,
            // Pay in the title is the headline range, so it wins over the text.
            salary: remoteish
              ? payFromText(title) || payFromText(`${title} ${row.description ?? ''}`)
              : null,
            remoteish,
          });
        }
        if (rows.length === 0 || !data.next) break;
      }

      // The list carries no posted date. A remote role reads its job page for
      // the date, the pay text and the job type. 80 roles keeps the run quick.
      const wanted = jobs.filter((job) => job.remoteish).slice(0, 80);
      let cursor = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, wanted.length) }, async () => {
          while (cursor < wanted.length) {
            const job = wanted[cursor];
            cursor += 1;
            const html = await careersPageHtml(slug, job.hash).catch(() => null);
            if (!html) continue;
            const posting = careersPagePosting(html);
            const banner = careersPageSalary(html);
            if (posting?.datePosted) job.postedAt = String(posting.datePosted);
            if (!job.employmentType && posting?.employmentType) {
              job.employmentType = careersPageType(posting.employmentType);
            }
            if (!job.salary) {
              job.salary = payFromText(
                `${job.title} ${banner} ${posting?.description ?? ''}`,
              );
            }
          }
        }),
      );

      return jobs.map(({ remoteish, hash, ...job }) => job);
    },

    /** Reads the pay from one Career Page job page. */
    async fetchSalary(slug, job) {
      const hash = String(job.url ?? job.id ?? '').match(/\/job\/([A-Za-z0-9_-]+)/)?.[1];
      if (!hash) return null;
      const html = await careersPageHtml(slug, hash).catch(() => null);
      if (!html) return null;
      const posting = careersPagePosting(html);
      const banner = careersPageSalary(html);
      if (!posting?.description && !banner) return null;
      return payFromText(`${job.title ?? ''} ${banner} ${posting?.description ?? ''}`);
    },
  },

  smartrecruiters: {
    label: 'SmartRecruiters',
    async fetchJobs(slug) {
      const jobs = [];
      const pageSize = 100;
      for (let page = 0; page < 5; page += 1) {
        const data = await getJson(
          `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?limit=${pageSize}&offset=${page * pageSize}`,
        );
        const content = data.content ?? [];
        for (const job of content) {
          const place = job.location ?? {};
          jobs.push({
            id: `sr:${job.id}`,
            title: job.name,
            locations: [place.city, place.region, countryName(place.country)]
              .filter(Boolean)
              .map(String),
            // `ref` is the API address, which shows JSON; use the public job page.
            url: `https://jobs.smartrecruiters.com/${encodeURIComponent(slug)}/${job.id}`,
            department: job.department?.label ?? null,
            employmentType: job.typeOfEmployment?.label ?? null,
            postedAt: job.releasedDate ?? null,
            // The list has no pay, so fetchSalary reads the job page instead.
            salary: null,
          });
        }
        if (content.length < pageSize) break;
      }
      return jobs;
    },

    /** Reads the pay from one SmartRecruiters job page. */
    async fetchSalary(slug, job) {
      const id = String(job.id ?? '').replace(/^sr:/, '');
      if (!id) return null;
      const data = await getJson(
        `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings/${encodeURIComponent(id)}`,
      );
      const structured = payFromSmartRecruiters(data.compensation);
      if (structured) return structured;
      const sections = (data.jobAd?.sections ?? []).map((section) => section.text ?? '').join(' ');
      return payFromText(sections);
    },
  },
};

export function getSource(name) {
  const source = sources[name];
  if (!source) throw new Error(`Unknown source "${name}". Use one of: ${Object.keys(sources).join(', ')}`);
  return source;
}
