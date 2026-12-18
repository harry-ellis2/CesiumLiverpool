// What the census feature can map: the Census 2021 tables it bakes and the
// indicators worked out from them. Shared by tools/build-census.mjs (which
// fetches the tables and checks every category code against the Nomis metadata)
// and the viewer. No Cesium and no DOM in here.
//
// Counts are stored, not percentages, so any group of areas can be added up and
// an indicator worked out from the sums (see model.js).

/**
 * Tables: Nomis dataset, the name of its category dimension, who is counted, and
 * the categories kept. Those in `cats` don't overlap and add up to the table's
 * total, which the build checks. `extra` categories are subtotals.
 */
export const TABLES = {
  TS001: { nomis: 'NM_2021_1', dim: 'C2021_RESTYPE_3', universe: 'usual residents', cats: [1, 2] },
  TS007A: { nomis: 'NM_2020_1', dim: 'C2021_AGE_19', universe: 'usual residents', cats: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18] },
  TS007B: { nomis: 'NM_2018_1', dim: 'C2021_AGE_12A', universe: 'usual residents', cats: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
  TS003: { nomis: 'NM_2023_1', dim: 'C2021_HHCOMP_15', universe: 'households', cats: [1, 2, 3, 1003, 1004, 1005, 1006, 1007], extra: [10] },
  TS017: { nomis: 'NM_2037_1', dim: 'C2021_HHSIZE_10', universe: 'households', cats: [1, 2, 3, 4, 5, 6, 7, 8, 9] },
  TS044: { nomis: 'NM_2062_1', dim: 'C2021_ACCTYPE_9', universe: 'households', cats: [1, 2, 3, 4, 5, 6, 7, 8] },
  TS045: { nomis: 'NM_2063_1', dim: 'C2021_CARS_5', universe: 'households', cats: [1, 2, 3, 4] },
  TS046: { nomis: 'NM_2064_1', dim: 'C2021_HEATING_13', universe: 'households', cats: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] },
  TS052: { nomis: 'NM_2070_1', dim: 'C2021_OCCRAT_BEDROOMS_6', universe: 'households', cats: [1, 2, 3, 4, 5] },
  TS054: { nomis: 'NM_2072_1', dim: 'C2021_TENURE_9', universe: 'households', cats: [1, 2, 3, 4, 5, 6, 7, 8] },
  TS059: { nomis: 'NM_2076_1', dim: 'C2021_HOURS_5', universe: 'people aged 16 and over in employment', cats: [1, 2, 3, 4] },
  TS061: { nomis: 'NM_2078_1', dim: 'C2021_TTWMETH_12', universe: 'people aged 16 and over in employment', cats: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
  TS063: { nomis: 'NM_2080_1', dim: 'C2021_OCC_10', universe: 'people aged 16 and over in employment', cats: [1, 2, 3, 4, 5, 6, 7, 8, 9] },
  TS066: { nomis: 'NM_2083_1', dim: 'C2021_EASTAT_20', universe: 'people aged 16 and over', cats: [1002, 7, 1007, 14, 15, 16, 17, 18, 19] },
  TS067: { nomis: 'NM_2084_1', dim: 'C2021_HIQUAL_8', universe: 'people aged 16 and over', cats: [1, 2, 3, 4, 5, 6, 7] },
  TS068: { nomis: 'NM_2085_1', dim: 'C2021_STUDENT_3', universe: 'people aged 5 and over', cats: [1, 2] },
  TS037: { nomis: 'NM_2055_1', dim: 'C2021_HEALTH_6', universe: 'usual residents', cats: [1, 2, 3, 4, 5] },
  TS038: { nomis: 'NM_2056_1', dim: 'C2021_DISABILITY_5', universe: 'usual residents', cats: [1, 2, 3, 4] },
  TS039: { nomis: 'NM_2057_1', dim: 'C2021_CARER_7', universe: 'people aged 5 and over', cats: [1, 2, 3, 4, 5, 6] },
  TS021: { nomis: 'NM_2041_1', dim: 'C2021_ETH_20', universe: 'usual residents', cats: [1001, 1002, 1003, 1004, 1005] },
  TS004: { nomis: 'NM_2024_1', dim: 'C2021_COB_12', universe: 'usual residents', cats: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
  TS029: { nomis: 'NM_2048_1', dim: 'C2021_ENGPRF_6', universe: 'people aged 3 and over', cats: [1, 2, 3, 4, 5] },
  TS030: { nomis: 'NM_2049_1', dim: 'C2021_RELIGION_10', universe: 'usual residents', cats: [1, 2, 3, 4, 5, 6, 7, 8, 9] },
};

export const TOPICS = [
  { id: 'people', label: 'People and age' },
  { id: 'households', label: 'Households' },
  { id: 'housing', label: 'Housing' },
  { id: 'travel', label: 'Cars and travel to work' },
  { id: 'work', label: 'Work and study' },
  { id: 'skills', label: 'Qualifications' },
  { id: 'health', label: 'Health and care' },
  { id: 'identity', label: 'Ethnic group, birth and language' },
  { id: 'religion', label: 'Religion' },
  { id: 'prices', label: 'House prices (Land Registry)' },
  { id: 'imd', label: 'Deprivation (IMD 2019)' },
];

export const COVID_TRAVEL = 'Census day was 21 March 2021, during a national lockdown. Far more people than usual worked from home and some were on furlough, so travel to work is not typical of other years.';
export const COVID_WORK = 'Census day was during the pandemic: furlough and lockdown may have affected answers about work.';
const AGE_NOTE = 'Not adjusted for age: areas with older residents tend to have more people with health conditions.';

/**
 * Indicators. A 'share' is sum(num) / table total, as a percentage.
 * `check` must match the official name of every category in `num`; the build fails if not.
 */
export const INDICATORS = [
  // people
  { id: 'density', topic: 'people', label: 'Population density', unit: 'people/km²', kind: 'density', source: 'TS006', of: 'Usual residents per square kilometre' },
  { id: 'medianAge', topic: 'people', label: 'Median age', unit: 'years', kind: 'medianAge', source: 'TS007A', dp: 0, of: 'Half of the residents are younger than this and half older. Estimated from five-year age bands, so it can be a year out' },
  { id: 'age0to15', topic: 'people', label: 'Aged 15 and under', table: 'TS007B', num: [1, 2, 3], check: /Aged (4 years and under|5 to 9|10 to 15)/ },
  { id: 'age16to24', topic: 'people', label: 'Aged 16 to 24', table: 'TS007B', num: [4, 5], check: /Aged (16 to 19|20 to 24)/ },
  { id: 'age65', topic: 'people', label: 'Aged 65 and over', table: 'TS007B', num: [9, 10, 11], check: /Aged (65 to 74|75 to 84|85 years and over)/ },
  // households
  { id: 'hhSize', topic: 'households', label: 'Average household size', unit: 'people', kind: 'hhSize', source: 'TS001 and TS017', dp: 2, of: 'People living in households divided by the number of households' },
  { id: 'onePerson', topic: 'households', label: 'One-person households', table: 'TS003', num: [1, 2], check: /^One-person household/ },
  { id: 'alone66', topic: 'households', label: 'Aged 66 and over living alone', table: 'TS003', num: [1], check: /^One-person household: Aged 66/ },
  { id: 'loneParent', topic: 'households', label: 'Lone parents with dependent children', table: 'TS003', num: [10], check: /Lone parent family: With dependent/ },
  // housing
  { id: 'owned', topic: 'housing', label: 'Home owned (outright or with a mortgage)', short: 'Home owned', table: 'TS054', num: [1, 2], check: /^Owned/ },
  { id: 'socialRent', topic: 'housing', label: 'Social rented', table: 'TS054', num: [4, 5], check: /^Social rented/ },
  { id: 'privateRent', topic: 'housing', label: 'Private rented', table: 'TS054', num: [6, 7], check: /^Private rented/ },
  { id: 'terraced', topic: 'housing', label: 'Terraced houses', table: 'TS044', num: [3], check: /^Terraced/ },
  { id: 'flats', topic: 'housing', label: 'Flats', table: 'TS044', num: [4, 5, 6, 7], check: /flats|converted|commercial/, of: 'Purpose-built, converted or shared buildings, and flats in commercial buildings' },
  { id: 'overcrowded', topic: 'housing', label: 'Fewer bedrooms than needed', table: 'TS052', num: [4, 5], check: /: -[12]/, of: 'Bedroom occupancy rating of -1 or less (the official measure of overcrowding)' },
  { id: 'noHeating', topic: 'housing', label: 'No central heating', table: 'TS046', num: [1], check: /^No central heating/ },
  { id: 'electricHeating', topic: 'housing', label: 'Electric central heating only', table: 'TS046', num: [4], check: /^Electric only/ },
  // travel
  { id: 'noCar', topic: 'travel', label: 'Households with no car or van', short: 'No car or van', table: 'TS045', num: [1], check: /^No cars or vans/ },
  { id: 'wfh', topic: 'travel', label: 'Worked mainly at or from home', table: 'TS061', num: [1], check: /at or from home/, note: COVID_TRAVEL },
  { id: 'drive', topic: 'travel', label: 'Drove to work (car or van)', table: 'TS061', num: [7], check: /^Driving a car or van/, note: COVID_TRAVEL },
  { id: 'publicTransport', topic: 'travel', label: 'Bus, train or metro to work', table: 'TS061', num: [2, 3, 4], check: /metro|^Train|^Bus/, note: COVID_TRAVEL },
  { id: 'walkCycle', topic: 'travel', label: 'Walked or cycled to work', table: 'TS061', num: [9, 10], check: /^Bicycle|^On foot/, note: COVID_TRAVEL },
  // work
  { id: 'employed', topic: 'work', label: 'In employment', table: 'TS066', num: [1002, 1007], check: /In employment$/, of: 'Includes full-time students with a job', note: COVID_WORK },
  { id: 'unemployed', topic: 'work', label: 'Unemployed', table: 'TS066', num: [7, 14], check: /: Unemployed$/, of: 'Looking for work and available to start. A share of everyone aged 16 and over, so lower than the headline unemployment rate', note: COVID_WORK },
  { id: 'retired', topic: 'work', label: 'Retired', table: 'TS066', num: [15], check: /: Retired$/ },
  { id: 'longTermSick', topic: 'work', label: 'Out of work: long-term sick or disabled', short: 'Long-term sick or disabled', table: 'TS066', num: [18], check: /Long-term sick or disabled$/ },
  { id: 'students', topic: 'work', label: 'Schoolchildren and full-time students', table: 'TS068', num: [1], check: /^Student$/ },
  { id: 'partTime', topic: 'work', label: 'Working 30 hours a week or less', table: 'TS059', num: [1, 2], check: /^Part-time/, note: COVID_WORK },
  { id: 'professional', topic: 'work', label: 'Managers and professionals', table: 'TS063', num: [1, 2, 3], check: /^[123]\. (Managers|Professional|Associate professional)/, of: 'Occupation groups 1 to 3' },
  { id: 'routine', topic: 'work', label: 'Operatives and elementary jobs', table: 'TS063', num: [8, 9], check: /^[89]\. (Process|Elementary)/, of: 'Process, plant and machine operatives, and elementary occupations (groups 8 and 9)' },
  // qualifications
  { id: 'noQuals', topic: 'skills', label: 'No qualifications', table: 'TS067', num: [1], check: /^No qualifications/ },
  { id: 'degree', topic: 'skills', label: 'Level 4 qualifications or above', table: 'TS067', num: [6], check: /^Level 4/, of: 'Degree, higher national diploma, professional qualification and similar' },
  // health
  { id: 'goodHealth', topic: 'health', label: 'Good or very good health', table: 'TS037', num: [1, 2], check: /^(Very good|Good) health/, note: AGE_NOTE },
  { id: 'badHealth', topic: 'health', label: 'Bad or very bad health', table: 'TS037', num: [4, 5], check: /^(Very bad|Bad) health/, note: AGE_NOTE },
  { id: 'disabled', topic: 'health', label: 'Disabled under the Equality Act', table: 'TS038', num: [1, 2], check: /^Disabled under the Equality Act/, note: AGE_NOTE },
  { id: 'carer', topic: 'health', label: 'Provides unpaid care', table: 'TS039', num: [2, 3, 4, 5, 6], check: /^Provides .* unpaid care a week/, note: AGE_NOTE },
  // ethnic group, birth, language
  { id: 'ethAsian', topic: 'identity', label: 'Asian, Asian British or Asian Welsh', table: 'TS021', num: [1001], check: /^Asian, Asian British or Asian Welsh$/ },
  { id: 'ethBlack', topic: 'identity', label: 'Black, Black British, Black Welsh, Caribbean or African', table: 'TS021', num: [1002], check: /^Black, Black British, Black Welsh, Caribbean or African$/ },
  { id: 'ethMixed', topic: 'identity', label: 'Mixed or Multiple ethnic groups', table: 'TS021', num: [1003], check: /^Mixed or Multiple ethnic groups$/ },
  { id: 'ethWhite', topic: 'identity', label: 'White', table: 'TS021', num: [1004], check: /^White$/ },
  { id: 'ethOther', topic: 'identity', label: 'Other ethnic group', table: 'TS021', num: [1005], check: /^Other ethnic group$/ },
  { id: 'bornAbroad', topic: 'identity', label: 'Born outside the UK', table: 'TS004', num: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11], check: /^(?!Europe: United Kingdom)/ },
  { id: 'otherLanguage', topic: 'identity', label: 'Main language is not English', table: 'TS029', num: [2, 3, 4, 5], check: /^Main language is not English/ },
  // religion (a voluntary question)
  { id: 'relNone', topic: 'religion', label: 'No religion', table: 'TS030', num: [1], check: /^No religion$/, note: 'The religion question was voluntary.' },
  { id: 'relChristian', topic: 'religion', label: 'Christian', table: 'TS030', num: [2], check: /^Christian$/, note: 'The religion question was voluntary.' },
  { id: 'relMuslim', topic: 'religion', label: 'Muslim', table: 'TS030', num: [6], check: /^Muslim$/, note: 'The religion question was voluntary.' },
  { id: 'relOther', topic: 'religion', label: 'Buddhist, Hindu, Jewish, Sikh or other religion', table: 'TS030', num: [3, 4, 5, 7, 8], check: /^(Buddhist|Hindu|Jewish|Sikh|Other religion)$/, note: 'The religion question was voluntary.' },
  // house prices
  { id: 'price', topic: 'prices', label: 'Median price paid for a home', unit: '£', kind: 'price', source: 'HM Land Registry Price Paid Data', dp: 0, of: 'Half of the homes sold went for less than this and half for more. Not a census figure', note: 'Areas with fewer than 5 sales in the period are left blank. A few sales can move the median a lot, and the mix of homes sold matters.' },
  // IMD 2019: the same scores the deprivation map uses
  ...[
    ['imd', 'Overall deprivation score'],
    ['inc', 'Income deprivation', true],
    ['emp', 'Employment deprivation', true],
    ['edu', 'Education and skills score'],
    ['hea', 'Health and disability score'],
    ['cri', 'Crime score'],
    ['bhs', 'Barriers to housing and services score'],
    ['env', 'Living environment score'],
  ].map(([key, label, share]) => ({
    id: `imd_${key}`,
    topic: 'imd',
    label,
    kind: 'imd',
    key,
    unit: share ? '%' : 'score',
    scale: share ? 100 : 1,
    dp: share ? 1 : key === 'hea' || key === 'cri' ? 2 : 1,
    source: 'Index of Multiple Deprivation 2019',
    of: share ? 'Share of people in this kind of deprivation, from the Index of Multiple Deprivation 2019' : 'A higher score means more deprived, relative to the rest of England',
  })),
];

for (const d of INDICATORS) {
  d.kind ||= 'share';
  d.unit ||= '%';
  d.dp ??= 1;
  if (d.table) {
    d.source ||= d.table;
    d.universe = TABLES[d.table].universe;
  }
}

export const byId = new Map(INDICATORS.map((d) => [d.id, d]));

/** The official names are precise but long. These are used in charts, where the chart's title carries the rest. */
export const SHORT = {
  TS007A: (t) => t.replace(/^Aged /, '').replace(/ years and under/, ' and under').replace(/ years and over/, '+').replace(/ years$/, '').replace(/ to /, '–').replace('4 and under', '0–4'),
  TS003: { 1: 'One person, aged 66 and over', 2: 'One person, under 66', 3: 'Family, all aged 66 and over', 1003: 'Married or civil partnership couple', 1004: 'Cohabiting couple', 1005: 'Lone parent', 1006: 'Other single family', 1007: 'Other household types' },
  TS044: { 4: 'Purpose-built flats', 5: 'Converted or shared house', 6: 'Other converted building', 7: 'In a commercial building', 8: 'Caravan or temporary structure' },
  TS046: { 11: 'Two or more types (not renewable)', 12: 'Two or more types (including renewable)' },
  TS054: { 3: 'Shared ownership', 4: 'Rents from the council', 5: 'Other social rented', 6: 'Private landlord or letting agency', 7: 'Other private rented' },
  TS066: {
    1002: 'In employment (not full-time students)',
    7: 'Unemployed (not full-time students)',
    1007: 'Full-time student in employment',
    14: 'Full-time student, unemployed',
    15: 'Retired',
    16: 'Student, not in the labour market',
    17: 'Looking after home or family',
    18: 'Long-term sick or disabled',
    19: 'Other, not in the labour market',
  },
  TS063: (t) => t.replace(/^\d\. /, ''),
  TS038: { 1: 'Disabled: activities limited a lot', 2: 'Disabled: activities limited a little', 3: 'Not disabled: long-term condition, not limiting', 4: 'Not disabled: no long-term condition' },
  TS039: (t) => t.replace(/ unpaid care a week$/, ' a week').replace(/^Provides (\d)/, '$1'),
  TS004: { 1: 'United Kingdom', 2: 'EU: member before 2004 (EU14)', 3: 'EU: joined in 2004 (EU8)', 4: 'EU: Bulgaria and Romania (EU2)', 5: 'EU: all other countries', 6: 'Europe outside the EU', 10: 'Oceania, Antarctica and other' },
  TS029: (t) => t.replace(/^Main language is not English.*?: /, 'Another main language: ').replace(/ \(English or Welsh in Wales\)/, '').replace(/: Can/, ': can'),
};
export function shortLabel(table, code, official) {
  const s = SHORT[table];
  return (typeof s === 'function' ? s(official) : s?.[code]) || official;
}
