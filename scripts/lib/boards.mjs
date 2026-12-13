/**
 * Puts a found board into data/companies.json, which is the list the site
 * reads. A board that is already there, by company id or by source and slug,
 * is left alone.
 */
import { readFile, writeFile } from 'node:fs/promises';

const BOARD_LIST = new URL('../../data/companies.json', import.meta.url);

export async function addCompanies(found) {
  const list = JSON.parse(await readFile(BOARD_LIST, 'utf8'));
  const boards = list.companies ?? [];
  const haveId = new Set(boards.map((company) => company.id));
  const haveBoard = new Set(boards.map((company) => `${company.source}:${company.slug}`));
  let count = 0;

  for (const company of found) {
    const board = `${company.source}:${company.slug}`;
    if (haveId.has(company.id) || haveBoard.has(board)) continue;
    boards.push({
      id: company.id,
      name: company.name,
      source: company.source,
      slug: company.slug,
      domain: company.domain ?? null,
      logo: null,
      accent: null,
    });
    haveId.add(company.id);
    haveBoard.add(board);
    count += 1;
  }

  if (count > 0) await writeFile(BOARD_LIST, JSON.stringify({ companies: boards }, null, 2));
  return { added: count, total: boards.length };
}
