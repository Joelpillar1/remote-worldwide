/**
 * Location rules: a role is listed only when it names the whole world,
 * or names no place at all.
 */

const WORLDWIDE = [
  /\bworld\s?-?wide\b/i,
  /\banywhere\b/i,
  /\bany\s+location\b/i,
  /\ball\s+locations\b/i,
  /\bglobal(ly)?\b/i,
  /\bearth\b/i,
  /\binternational\b/i,
  /\blocation\s+independent\b/i,
  /\bfully\s+remote\b/i,
  /\bremote\s+first\b/i,
  /\bdistributed\b/i,
  /\bno\s+(country|location|region)\b/i,
];

/** Places that limit a role to one country or one region. */
const PLACES = [
  'afghanistan','albania','algeria','andorra','angola','argentina','armenia','australia','austria','azerbaijan',
  'bahrain','bangladesh','belarus','belgium','belize','benin','bhutan','bolivia','bosnia','botswana','brazil','brunei','bulgaria','burkina','burundi',
  'cambodia','cameroon','canada','chad','chile','china','colombia','congo','costa rica','croatia','cuba','cyprus','czech',
  'denmark','dominican','ecuador','egypt','salvador','eritrea','estonia','eswatini','ethiopia',
  'fiji','finland','france','gabon','gambia','georgia','germany','ghana','greece','greenland','guatemala','guinea','guyana',
  'haiti','honduras','hong kong','hungary','iceland','india','indonesia','iran','iraq','ireland','israel','italy','ivory coast',
  'jamaica','japan','jordan','kazakhstan','kenya','kosovo','kuwait','kyrgyzstan','laos','latvia','lebanon','lesotho','liberia','libya','liechtenstein','lithuania','luxembourg',
  'macau','madagascar','malawi','malaysia','maldives','mali','malta','mauritania','mauritius','mexico','moldova','monaco','mongolia','montenegro','morocco','mozambique','myanmar',
  'namibia','nepal','netherlands','new zealand','nicaragua','niger','nigeria','north macedonia','norway',
  'oman','pakistan','palestine','panama','papua','paraguay','peru','philippines','poland','portugal','puerto rico','qatar','romania','russia','rwanda',
  'saudi','senegal','serbia','seychelles','sierra leone','singapore','slovakia','slovenia','somalia','south africa','south korea','north korea','south sudan','spain','sri lanka','sudan','suriname','sweden','switzerland','syria',
  'taiwan','tajikistan','tanzania','thailand','togo','tonga','tunisia','turkey','turkmenistan','uganda','ukraine','united arab emirates','united kingdom','united states','uruguay','uzbekistan',
  'vanuatu','venezuela','vietnam','yemen','zambia','zimbabwe',
  // short forms and regions
  'usa','u.s.','u.k.','uk','eu','europe','emea','apac','latam','latin america','north america','south america','central america','asia','africa','oceania','middle east','balkans','nordics','benelux','dach','anz','caribbean',
  'alabama','alaska','arizona','arkansas','california','colorado','connecticut','delaware','florida','hawaii','idaho','illinois','indiana','iowa','kansas','kentucky','louisiana','maine','maryland','massachusetts','michigan','minnesota','mississippi','missouri','montana','nebraska','nevada','new hampshire','new jersey','new mexico','new york','north carolina','north dakota','ohio','oklahoma','oregon','pennsylvania','rhode island','south carolina','south dakota','tennessee','texas','utah','vermont','virginia','washington','west virginia','wisconsin','wyoming',
  'new york city','nyc','bay area','silicon valley','washington dc','north central','south central','midwest','west coast','east coast','new england','tri-state',
  'calgary','edmonton','ottawa','winnipeg','saskatchewan','manitoba','alberta','british columbia','ontario','quebec','canberra',
  'socal','nocal','pacnw','dc metro','northern va','southwest','southeast','northeast','northwest','americas',
  'las vegas','salt lake city','san diego','san antonio','fort worth','dallas','houston','phoenix','portland','philadelphia','pittsburgh','raleigh','nashville','detroit','minneapolis','columbus','cleveland','cincinnati','st. louis','sacramento','orlando','tampa','charlotte','honolulu',
  'london','berlin','paris','madrid','barcelona','amsterdam','dublin','lisbon','warsaw','stockholm','milan','rome','munich','zurich','vienna','prague','toronto','vancouver','montreal','boston','new york city','san francisco','seattle','austin','chicago','denver','atlanta','los angeles','miami','sydney','melbourne','tokyo','osaka','seoul','beijing','shanghai','shenzhen','bangalore','bengaluru','mumbai','delhi','pune','hyderabad','gurgaon','gurugram','noida','chennai','tel aviv','dubai','riyadh','cape town','johannesburg','lagos','nairobi','sao paulo','são paulo','mexico city','bogota','bogotá','buenos aires','santiago','lima','manila','jakarta','bangkok','ho chi minh','hanoi','kuala lumpur','taipei',
];

function normalize(text) {
  return text
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[|/;,()[\]{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Two-letter codes for the US states and the Canadian provinces. */
const CODES = new Set([
  'al','ak','az','ar','ca','co','ct','de','fl','ga','hi','id','il','in','ia','ks','ky','la','me','md','ma','mi','mn','ms','mo','mt','ne','nv','nh','nj','nm','ny','nc','nd','oh','ok','or','pa','ri','sc','sd','tn','tx','ut','vt','va','wa','wv','wi','wy','dc',
  'ab','bc','mb','nb','nl','ns','nt','nu','on','pe','qc','sk','yt',
  'us','uk',
]);

/** True for a pair of state codes, such as "NJ/PA" or "IL/MO". */
function hasCodePair(text) {
  for (const match of text.matchAll(/(?:^|[^a-z])([a-z]{2})\s*\/\s*([a-z]{2})(?=[^a-z]|$)/g)) {
    if (CODES.has(match[1]) && CODES.has(match[2])) return true;
  }
  return false;
}

function hasPlace(text) {
  return PLACES.some((place) =>
    new RegExp(`(^|\\s)${place.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(text),
  );
}

/**
 * @param {Array<string|null|undefined>} locations
 * @returns {boolean} true when the role has no country limit
 */
/** Words that mean the role needs an office, so it is not open anywhere. */
const NOT_REMOTE = [/\bhybrid\b/i, /\bon-?site\b/i, /\bin-?office\b/i, /\b(office|commute)\s+(based|required)\b/i];

/** Words that say the role is done from home. */
const REMOTE = [
  /\bremote\b/i,
  /\banywhere\b/i,
  /\bwork\s+from\s+home\b/i,
  /\bwfh\b/i,
  /\btelecommut/i,
  /\bvirtual\b/i,
];

export function isWorldwide(locations) {
  const parts = locations
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim());

  const text = normalize(parts.join(' '));

  if (parts.length === 0) return true; // no place named
  if (NOT_REMOTE.some((pattern) => pattern.test(text))) return false;
  if (hasCodePair(parts.join(' ').toLowerCase())) return false;
  if (WORLDWIDE.some((pattern) => pattern.test(text))) return true;
  if (hasPlace(text)) return false;

  // Left over after removing "remote" and filler words: no place named.
  const rest = text
    .replace(/\bremote\b|\bhybrid\b|\bfriendly\b|\boptional\b|\bposition\b|\brole\b|\bwork\b|\bfrom\b|\bhome\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return rest === '' || rest === '-';
}

/**
 * True when a role says it is remote, even when it names a country or a city.
 * Such a role still needs a person in that place, so the card shows the place.
 *
 * @param {Array<string|null|undefined>} locations
 * @returns {boolean}
 */
export function isRemoteRole(locations) {
  const parts = (locations ?? []).filter(
    (item) => typeof item === 'string' && item.trim() !== '',
  );
  if (parts.length === 0) return false;

  const text = normalize(parts.join(' '));
  if (NOT_REMOTE.some((pattern) => pattern.test(text))) return false;
  return REMOTE.some((pattern) => pattern.test(text));
}

/**
 * True when a role title names a country, city or region, for example
 * "B2B Marketing - India". Such a role is not open worldwide, even when the
 * location field only says "Remote".
 *
 * @param {string|null|undefined} title
 * @returns {boolean}
 */
export function titleNamesPlace(title) {
  if (typeof title !== 'string' || title.trim() === '') return false;
  // The pair check needs the slash. normalize() removes it, so it uses the raw title.
  return hasPlace(normalize(title)) || hasCodePair(title.toLowerCase());
}

/** Human label for the job card. */
export function locationLabel(locations, fallback = 'Worldwide') {
  const parts = locations
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim());
  return parts.length === 0 ? fallback : parts.join(' · ');
}
