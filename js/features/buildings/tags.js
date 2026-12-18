// OpenStreetMap tags -> what the building explorer shows: a use (a broad group
// for colouring plus a plain label), a name, the build date as recorded, and
// any height or floor count mappers have entered. Pure; the build script
// (tools/build-buildings.mjs) runs it once and bakes the answers into data/.
//
// Nothing is guessed: a building tagged only building=yes has no recorded use,
// and a date is kept only when a mapper entered one.

/** Broad groups, in legend order. The index is what data/buildings.bin.gz stores. */
export const USES = [
  { id: 'unknown', label: 'Use not recorded' },
  { id: 'home', label: 'Homes' },
  { id: 'retail', label: 'Shops' },
  { id: 'office', label: 'Offices and commercial' },
  { id: 'industry', label: 'Industry and storage' },
  { id: 'education', label: 'Education' },
  { id: 'health', label: 'Health' },
  { id: 'religious', label: 'Places of worship' },
  { id: 'civic', label: 'Public and civic' },
  { id: 'leisure', label: 'Culture, sport and leisure' },
  { id: 'hospitality', label: 'Hotels, pubs and food' },
  { id: 'transport', label: 'Transport and parking' },
  { id: 'minor', label: 'Garages, sheds and outbuildings' },
  { id: 'construction', label: 'Under construction' },
  { id: 'other', label: 'Other' },
];
const U = Object.fromEntries(USES.map((u, i) => [u.id, i]));

// building=* values -> group. Values not listed (and building=yes) fall back
// to the other tags, then to 'other' (an unusual value) or 'unknown' (yes).
const BUILDING = {
  home: 'house residential apartments terrace detached semidetached_house semi bungalow dormitory flats houseboat static_caravan cabin farm maisonette',
  retail: 'retail supermarket kiosk shop',
  office: 'commercial office',
  industry: 'industrial warehouse factory manufacture storage_tank silo works depot hangar',
  education: 'school university college kindergarten',
  health: 'hospital clinic',
  religious: 'church cathedral chapel mosque synagogue temple religious shrine monastery',
  civic: 'civic public government townhall fire_station police courthouse library',
  leisure: 'sports_hall stadium grandstand sports_centre pavilion theatre cinema museum',
  hospitality: 'hotel pub restaurant',
  transport: 'train_station transportation parking bus_station',
  minor: 'garage garages shed carport hut greenhouse roof outbuilding farm_auxiliary barn stable service toilets',
  construction: 'construction',
};
const BUILDING_USE = new Map();
for (const [use, list] of Object.entries(BUILDING)) for (const v of list.split(' ')) BUILDING_USE.set(v, U[use]);

// amenity / shop / office / tourism / leisure / healthcare on the outline itself
const AMENITY = {
  education: 'school university college kindergarten library_school',
  health: 'hospital clinic doctors dentist pharmacy',
  religious: 'place_of_worship monastery',
  civic: 'townhall fire_station police courthouse library community_centre post_office social_facility',
  leisure: 'theatre cinema arts_centre nightclub events_venue concert_hall',
  hospitality: 'pub bar restaurant cafe fast_food',
  transport: 'parking bus_station ferry_terminal fuel',
};
const AMENITY_USE = new Map();
for (const [use, list] of Object.entries(AMENITY)) for (const v of list.split(' ')) AMENITY_USE.set(v, U[use]);

/** 'semidetached_house' -> 'Semidetached house' */
export const humanise = (v) => {
  const s = String(v).replace(/[_;]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s ? s[0].toUpperCase() + s.slice(1) : '';
};

const LABELS = {
  yes: '',
  semidetached_house: 'Semi-detached house',
  semi: 'Semi-detached house',
  apartments: 'Flats',
  terrace: 'Terraced houses',
  residential: 'Housing',
  place_of_worship: 'Place of worship',
  fast_food: 'Takeaway',
  train_station: 'Railway station',
  transportation: 'Transport building',
  sports_centre: 'Sports centre',
  sports_hall: 'Sports hall',
  townhall: 'Town hall',
  fire_station: 'Fire station',
  arts_centre: 'Arts centre',
  community_centre: 'Community centre',
  social_facility: 'Social care',
  farm_auxiliary: 'Farm building',
  doctors: "Doctors' surgery",
  commercial: 'Commercial',
  industrial: 'Industrial',
  public: 'Public building',
  civic: 'Civic building',
  religious: 'Religious building',
  construction: 'Under construction',
  roof: 'Roof or canopy',
};
const label = (v) => LABELS[v] ?? humanise(v);

/**
 * { building, amenity, shop, office, tourism, leisure, healthcare, ... } ->
 * { use: index into USES, label: 'Church' | '' }. The label is the most
 * specific thing recorded, e.g. building=yes + amenity=pub -> 'Pub'.
 */
export function useOf(tags) {
  const b = String(tags.building || 'yes').split(';')[0].trim().toLowerCase();
  const a = tags.amenity && String(tags.amenity).toLowerCase();
  let use = BUILDING_USE.get(b);
  let text = b !== 'yes' ? label(b) : '';
  if (a && AMENITY_USE.has(a)) {
    // amenity says more than a generic building value (yes, commercial, public...)
    if (use === undefined || ['yes', 'commercial', 'public', 'civic', 'retail', 'industrial'].includes(b)) use = AMENITY_USE.get(a);
    if (!text || ['commercial', 'public', 'civic', 'retail'].includes(b)) text = label(a);
  }
  if (use === undefined && tags.shop) {
    use = U.retail;
    text ||= tags.shop === 'yes' ? 'Shop' : `${label(tags.shop)} (shop)`;
  }
  if (use === undefined && tags.office) {
    use = U.office;
    text ||= tags.office === 'yes' ? 'Office' : `${label(tags.office)} (office)`;
  }
  if (use === undefined && tags.healthcare) {
    use = U.health;
    text ||= label(tags.healthcare);
  }
  if (use === undefined && tags.tourism) {
    const t = String(tags.tourism);
    if (/^(hotel|hostel|guest_house|apartment)$/.test(t)) use = U.hospitality;
    else if (/^(museum|gallery|attraction)$/.test(t)) use = U.leisure;
    if (use !== undefined) text ||= label(t);
  }
  if (use === undefined && tags.leisure) {
    use = U.leisure;
    text ||= label(tags.leisure);
  }
  if (use === undefined && tags.man_made) {
    use = /^(silo|storage_tank|works|gasometer|crane|water_tower|wastewater_plant)$/.test(tags.man_made) ? U.industry : U.other;
    text ||= label(tags.man_made);
  }
  if (use === undefined) use = b === 'yes' ? U.unknown : U.other;
  return { use, label: text };
}

const DATE_KEYS = ['start_date', 'building:start_date', 'construction_date', 'year_of_construction', 'building:year_built', 'year_built'];

/**
 * The build date exactly as recorded (tidied), or '' if none was. Never
 * guessed: "C19" stays "C19", "~1850" becomes "about 1850", a full ISO date
 * keeps only its year when the day is a placeholder (01-01).
 */
export function dateOf(tags) {
  const raw = DATE_KEYS.map((k) => tags[k]).find((v) => v !== undefined && String(v).trim() !== '');
  if (raw === undefined) return '';
  let s = String(raw).trim().slice(0, 40);
  s = s.replace(/^(\d{4})-01-01$/, '$1').replace(/^(\d{4})-(\d\d)$/, '$1');
  s = s.replace(/^~\s*(\d{3,4})$/, 'about $1');
  s = s.replace(/^c(?:a|irca)?\.?\s*(\d{3,4})$/i, 'about $1');
  s = s.replace(/^before\s+(\d{3,4})$/i, 'before $1').replace(/^after\s+(\d{3,4})$/i, 'after $1');
  s = s.replace(/^(\d{4})\s*\.\.\s*(\d{4})$/, '$1 to $2').replace(/^(\d{4})\s*[-–]\s*(\d{4})$/, '$1 to $2');
  s = s.replace(/^C(\d{2})$/, (_, c) => `${ordinal(+c)} century`);
  return s;
}
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;

/** A recorded height in metres ('25', '25 m', "82'"), or NaN. */
export function heightTag(v) {
  if (v === undefined || v === null) return NaN;
  const s = String(v).trim().toLowerCase();
  let m = /^(\d+(?:\.\d+)?)\s*(m|metres|meters)?$/.exec(s);
  if (m) return +m[1];
  m = /^(\d+(?:\.\d+)?)\s*(?:'|ft|feet)$/.exec(s);
  if (m) return +(+m[1] * 0.3048).toFixed(1);
  m = /^(\d+)'\s*(\d+)"$/.exec(s);
  if (m) return +((+m[1] + +m[2] / 12) * 0.3048).toFixed(1);
  return NaN;
}

/** building:levels as a whole number of floors above ground, or 0 if not recorded. */
export function levelsTag(v) {
  const n = Number(String(v ?? '').trim());
  return Number.isFinite(n) && n > 0 && n < 200 ? Math.round(n) : 0;
}

/** The name to show: name, else a few other naming tags, else ''. */
export function nameOf(tags) {
  for (const k of ['name', 'name:en', 'official_name', 'loc_name']) {
    const v = tags[k] && String(tags[k]).trim();
    if (v) return v.slice(0, 120);
  }
  return '';
}
