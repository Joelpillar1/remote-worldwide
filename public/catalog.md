# RemoteHut catalog

> Every public page and data file on https://remotehut.remote-worldwide.workers.dev, in Markdown. Data refreshed 2026-12-13.

## Pages

- [RemoteHut — remote job board](https://remotehut.remote-worldwide.workers.dev/)
- [Remote companies hiring now](https://remotehut.remote-worldwide.workers.dev/companies/)
- [Remote job salaries by role](https://remotehut.remote-worldwide.workers.dev/salaries/)
- [Remote work notes](https://remotehut.remote-worldwide.workers.dev/blog/)
- [What 4,623 remote roles say about remote hiring in 2026](https://remotehut.remote-worldwide.workers.dev/blog/remote-hiring-data-2026/)
- [How to read a pay range on a remote job post](https://remotehut.remote-worldwide.workers.dev/blog/how-to-read-a-pay-range/)
- [Where remote jobs are published: follow the company career page](https://remotehut.remote-worldwide.workers.dev/blog/where-remote-jobs-are-published/)

## Data files

- [llms.txt](https://remotehut.remote-worldwide.workers.dev/llms.txt): Short guide for answer engines
- [llms-full.txt](https://remotehut.remote-worldwide.workers.dev/llms-full.txt): Every page as plain text
- [ai.txt](https://remotehut.remote-worldwide.workers.dev/ai.txt): Crawler rules and how to cite
- [ai-snapshot.json](https://remotehut.remote-worldwide.workers.dev/ai-snapshot.json): Counts, pay and companies as JSON
- [catalog.md](https://remotehut.remote-worldwide.workers.dev/catalog.md): Every page and data file in Markdown
- [sitemap.xml](https://remotehut.remote-worldwide.workers.dev/sitemap.xml): Every indexable page
- [robots.txt](https://remotehut.remote-worldwide.workers.dev/robots.txt): Crawl rules
- [Blog feed](https://remotehut.remote-worldwide.workers.dev/blog/feed.xml): the notes as RSS.

## What is on the board

- 363 companies with 4,623 live remote roles.
- 3,588 roles publish a yearly US dollar range. Median advertised pay: $170K.
- Middle 50% of advertised pay: $130K to $217K.
- 11 places named by the roles, from anywhere in the world to one country.

## How the data is made

RemoteHut reads the public job list on each company's own careers page. For every role it keeps the title, the place, the pay text, the posted date and the apply link. A role is kept only when all three of pay, place and date are present. A second copy of the same title at the same company is dropped, and the apply link is checked before the role is shown.

The salary numbers use only yearly US dollar ranges, and turn a range into its midpoint. Hourly, monthly and other currency pay stays out of the tables. Percentiles come from those midpoints. Nothing is modelled or adjusted for cost of living. The board is a sample of companies that publish pay, not the whole job market.

## How to cite

Say it is advertised pay from RemoteHut, read on 2026-12-13, and link to the page you used.
