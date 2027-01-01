import { describe, expect, it } from 'vitest';
import { cityKey, departmentFromPostcode, formatPlace, placeFromLabel, placeFromPhoton, rankCommunes } from './geo';

describe('cityKey', () => {
  it('compare les villes sans accents, majuscules, tirets ni apostrophes, « St » valant « Saint »', () => {
    expect(cityKey('St-Étienne')).toBe('saint etienne');
    expect(cityKey(' SAINT ETIENNE ')).toBe('saint etienne');
    expect(cityKey("L'Isle-Jourdain")).toBe(cityKey('l isle jourdain'));
    expect(cityKey('Strasbourg')).toBe('strasbourg');
  });
});

describe('departmentFromPostcode', () => {
  it.each([
    ['75008', '75'],
    ['69003', '69'],
    ['01000', '01'],
    ['20000', '2A'],
    ['20167', '2A'],
    ['20200', '2B'],
    ['20600', '2B'],
    ['97400', '974'],
    ['97110', '971'],
  ])('%s → %s', (cp, dep) => expect(departmentFromPostcode(cp)).toBe(dep));

  it('ignore les codes invalides', () => {
    expect(departmentFromPostcode(null)).toBeNull();
    expect(departmentFromPostcode('')).toBeNull();
    expect(departmentFromPostcode('1000')).toBeNull();
  });
});

describe('placeFromPhoton', () => {
  it('lit une ville française', () => {
    const p = placeFromPhoton({
      geometry: { coordinates: [4.83, 45.76] },
      properties: { name: 'Lyon', type: 'city', postcode: '69001;69002', countrycode: 'fr' },
    });
    expect(p).toMatchObject({ city: 'Lyon', postcode: '69001', department: '69', country_code: 'FR', lat: 45.76 });
  });

  it("n'attribue pas de département hors de France", () => {
    const p = placeFromPhoton({
      geometry: { coordinates: [2.17, 41.38] },
      properties: {
        name: 'Carrer de Mallorca',
        type: 'street',
        city: 'Barcelona',
        postcode: '08013',
        countrycode: 'es',
      },
    });
    expect(p).toMatchObject({ city: 'Barcelona', department: null, country_code: 'ES' });
    expect(formatPlace(p)).toBe('Barcelona (ES)');
  });
});

describe('rankCommunes', () => {
  const c = (nom: string, population: number) => ({ nom, population, codeDepartement: '', codesPostaux: [] });

  it('met le nom exact, puis les plus peuplées commençant par la saisie', () => {
    const ranked = rankCommunes(
      [c('Saint-Juvat', 663), c('Sainte-Julie', 1094), c('Saint-Junien', 11415), c('Saint-Just-Saint-Rambert', 15764)],
      'saint-ju',
    );
    expect(ranked.map((x) => x.nom)).toEqual([
      'Saint-Just-Saint-Rambert',
      'Saint-Junien',
      'Saint-Juvat',
      'Sainte-Julie',
    ]);
  });

  it('ignore accents et tirets', () => {
    const ranked = rankCommunes([c('Saint-Étienne-du-Rouvray', 28000), c('Saint-Étienne', 173000)], 'saint etienne');
    expect(ranked[0].nom).toBe('Saint-Étienne');
  });
});

describe('placeFromLabel', () => {
  it('relit « Ville (département) » et « Ville (pays) »', () => {
    expect(placeFromLabel('Lézignan-Corbières (11)')).toMatchObject({
      city: 'Lézignan-Corbières',
      department: '11',
      country_code: 'FR',
    });
    expect(placeFromLabel('Ajaccio (2A)')).toMatchObject({ city: 'Ajaccio', department: '2A', country_code: 'FR' });
    expect(placeFromLabel('Saint-Denis (974)')).toMatchObject({ department: '974' });
    expect(placeFromLabel('Barcelona (ES)')).toMatchObject({ city: 'Barcelona', department: null, country_code: 'ES' });
    expect(placeFromLabel('Tours')).toMatchObject({ city: 'Tours', country_code: null });
  });

  it('est l’inverse de formatPlace', () => {
    for (const label of ['Toulouse (31)', 'Bastia (2B)', 'Barcelona (ES)']) {
      expect(formatPlace(placeFromLabel(label))).toBe(label);
    }
  });
});
