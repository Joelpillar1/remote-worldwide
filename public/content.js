/* Filter for the company directory. The page works without this file. */
const input = document.querySelector('#company-filter');
const count = document.querySelector('#company-count');
const empty = document.querySelector('#company-empty');

if (input) {
  const rows = [...document.querySelectorAll('.company-row')];
  const groups = [...document.querySelectorAll('.company-group')];
  const total = rows.length;

  const apply = () => {
    const query = input.value.trim().toLowerCase();
    let shown = 0;

    for (const row of rows) {
      const match = query === '' || (row.dataset.name ?? '').includes(query);
      row.hidden = !match;
      if (match) shown += 1;
    }

    for (const group of groups) {
      group.hidden = ![...group.querySelectorAll('.company-row')].some((row) => !row.hidden);
    }

    count.textContent = query === '' ? `${total.toLocaleString('en-US')} companies` : `${shown.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} companies`;
    empty.hidden = shown !== 0;
  };

  input.addEventListener('input', apply);
  apply();
}
