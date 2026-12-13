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
