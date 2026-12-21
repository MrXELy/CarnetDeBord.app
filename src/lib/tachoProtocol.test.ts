import { describe, expect, it } from 'vitest';
import {
  PacketAssembler,
  asciiOrNull,
  decodeMinutes,
  decodeOdometer,
  formatMinutes,
  odometerGuesses,
  parseHex,
  parseUdsResponse,
  plausibleKm,
  readDidData,
  readDidRequest,
  splitMessage,
  toHex,
} from './tachoProtocol';

describe('hexadécimal', () => {
  it('lit les écritures courantes', () => {
    expect(toHex(parseHex('22 f9 05')!)).toBe('22 F9 05');
    expect(toHex(parseHex('22F905')!)).toBe('22 F9 05');
    expect(toHex(parseHex('22-F9:05')!)).toBe('22 F9 05');
  });
  it('refuse le reste', () => {
    expect(parseHex('')).toBeNull();
    expect(parseHex('2')).toBeNull();
    expect(parseHex('zz')).toBeNull();
  });
});

describe('découpage en paquets', () => {
  it('un message court tient dans un paquet [1, 1]', () => {
    expect(splitMessage(readDidRequest(0xf905), 18).map(toHex)).toEqual(['01 01 22 F9 05']);
  });
  it('un message long : [total, 1] puis [0, n]', () => {
    const data = Uint8Array.from({ length: 40 }, (_, i) => i);
    const packets = splitMessage(data, 18);
    expect(packets.map((p) => toHex(p.subarray(0, 2)))).toEqual(['03 01', '00 02', '00 03']);
    expect(packets.map((p) => p.length)).toEqual([20, 20, 6]);
  });
  it('se reconstitue à l’identique', () => {
    const data = Uint8Array.from({ length: 50 }, (_, i) => (i * 7) & 0xff);
    const asm = new PacketAssembler();
    const results = splitMessage(data, 18).map((p) => asm.push(p));
    expect(results.slice(0, -1)).toEqual([null, null]);
    expect(Array.from(results.at(-1)!)).toEqual(Array.from(data));
  });
  it('signale un paquet manquant puis repart sur le message suivant', () => {
    const asm = new PacketAssembler();
    const packets = splitMessage(new Uint8Array(40), 18);
    asm.push(packets[0]);
    expect(() => asm.push(packets[2])).toThrow('Paquet 3 reçu, attendu 2');
    expect(toHex(asm.push(parseHex('01 01 62 F9 05 41')!)!)).toBe('62 F9 05 41');
  });
});

describe('réponses UDS', () => {
  it('positive : données de l’identifiant demandé', () => {
    const r = parseUdsResponse(parseHex('62 F9 05 41 42')!);
    expect(r?.kind).toBe('positive');
    expect(toHex(readDidData(r, 0xf905)!)).toBe('41 42');
    expect(readDidData(r, 0xf906)).toBeNull();
  });
  it('négative et « patientez »', () => {
    expect(parseUdsResponse(parseHex('7F 22 31')!)).toEqual({ kind: 'negative', service: 0x22, code: 0x31 });
    expect(parseUdsResponse(parseHex('7F 22 78')!)).toEqual({ kind: 'pending', service: 0x22 });
  });
});

describe('aide à la lecture', () => {
  it('texte lisible', () => {
    expect(asciiOrNull(new TextEncoder().encode('ABCDEFGH123456789'))).toBe('ABCDEFGH123456789');
    expect(asciiOrNull(parseHex('00 01 02 03')!)).toBeNull();
  });
  it('kilométrage par pas de 5 m', () => {
    // 123 456,7 km = 24 691 340 pas de 5 m = 0x0178C28C
    const km = odometerGuesses(parseHex('01 78 C2 8C')!).find((g) => g.label === 'pas de 5 m')!.km;
    expect(km).toBeCloseTo(123456.7, 1);
    expect(plausibleKm(km)).toBe(true);
    expect(odometerGuesses(parseHex('01')!)).toEqual([]);
  });
  it('kilométrage F912 : 4 octets par pas de 5 m', () => {
    expect(decodeOdometer(parseHex('01 78 C2 8C')!)).toBeCloseTo(123456.7, 3);
    expect(decodeOdometer(parseHex('FF FF FF FF')!)).toBeCloseTo(21474836.475, 3);
    expect(decodeOdometer(parseHex('01 78 C2')!)).toBeNull();
  });
  it('durées en minutes (temps de conduite)', () => {
    expect(decodeMinutes(parseHex('01 07')!)).toBe(263);
    expect(formatMinutes(263)).toBe('4h23');
    expect(decodeMinutes(parseHex('FA 00')!)).toBeNull();
    expect(decodeMinutes(parseHex('07')!)).toBeNull();
  });
});
