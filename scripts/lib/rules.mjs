/**
 * Rules every role on the board must pass.
 *
 * 1. No repeat: one role per company and title. A role posted once per city
 *    repeats the city in the title, e.g. "Advisor (Porto)", so the key drops a
 *    bracket at the end of the title.
 * 2. Live link: the apply page must answer. Only 404 and 410 count as dead,
 *    because 403 and 429 mean "bot blocked", not "job gone".
 * 3. Full card: posted time, remote place and pay range must be there.
 */

export function titleKey(title) {
  let text = String(title ?? '').trim();
  if (text.endsWith(')')) {
    const at = text.indexOf(' (');
    if (at > 0) text = text.slice(0, at).trim();
  }
  return text.toLowerCase();
}

export function roleKey(companyId, title) {
  return `${companyId}|${titleKey(title)}`;
}

/** The company must publish a pay range. */
export function hasPay(job) {
  return String(job.salary ?? '').trim() !== '';
}

/** The role must have a posted date. */
export function hasPostedAt(job) {
  return String(job.postedAt ?? '').trim() !== '';
}

/** The role must name where it is remote. */
export function hasPlace(job) {
  return (job.locations ?? []).map((part) => String(part ?? '').trim()).some(Boolean);
}

/** Rule 3: a card with no pay, no date or no place is not shown. */
export function hasFullCard(job) {
  return hasPay(job) && hasPostedAt(job) && hasPlace(job);
}

const DEAD_STATUS = new Set([404, 410]);

async function checkOnce(url) {
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36',
        accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(15000),
    });
    // Read a little of the page so the connection closes cleanly.
    await response.body?.cancel();
    return DEAD_STATUS.has(response.status) ? false : true;
  } catch {
    // A timeout or a network error is not proof that the role is gone.
    return true;
  }
}

/**
 * Rule 2: true when the apply page answers, or when only a bot block stops us.
 * Some boards answer 404 for a moment under load, so a "not found" is checked
 * a second time before the role is called dead.
 */
export async function isLiveLink(url) {
  if (!/^https?:\/\//i.test(String(url ?? ''))) return false;
  if (await checkOnce(url)) return true;
  await new Promise((resolve) => setTimeout(resolve, 1200));
  return checkOnce(url);
}

/** Runs `task` over `items`, `size` at a time, and keeps the order. */
export async function mapLimit(items, size, task) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await task(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return results;
}
