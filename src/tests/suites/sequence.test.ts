import { describe, expect, test } from 'vitest';
import { describeCurrentValue, describeNextValue, getCacheStatement, getNextUnreservedValue, getRestartStatement, getValueAfter, SequenceDetails } from '../../database/sequence';

const sequence = (details: Partial<SequenceDetails> = {}): SequenceDetails => ({
  start: `1`, increment: `1`, minimum: `1`, maximum: `100`, cycle: false, cache: 0, ...details
});

describe(`Next value of a sequence`, () => {
  test(`Starting value when it was never used`, () => {
    expect(getNextUnreservedValue(sequence({ start: `10` }))).toBe(`10`);
    expect(describeNextValue(sequence({ start: `10`, cache: 20 }))).toBe(`10`);
  });

  test(`Current value`, () => {
    expect(describeCurrentValue(sequence())).toBe(`none, not used yet`);
    expect(describeCurrentValue(sequence({ lastReserved: `41` }))).toBe(`41`);
    expect(describeCurrentValue(sequence({ lastReserved: `20`, cache: 20 }))).toBe(`20, or an earlier one if some are still in cache`);
  });

  test(`Without cache`, () => {
    expect(describeNextValue(sequence({ lastReserved: `41` }))).toBe(`42`);
    expect(describeNextValue(sequence({ lastReserved: `50`, increment: `-5` }))).toBe(`45`);
  });

  test(`With cache, earlier values might still be used`, () => {
    expect(describeNextValue(sequence({ lastReserved: `20`, cache: 20 }))).toBe(`21, or an earlier one still in cache`);
  });

  test(`No more values`, () => {
    expect(getNextUnreservedValue(sequence({ lastReserved: `100` }))).toBeUndefined();
    expect(getNextUnreservedValue(sequence({ lastReserved: `1`, increment: `-1` }))).toBeUndefined();
  });

  test(`Cycles to the other end`, () => {
    expect(getNextUnreservedValue(sequence({ lastReserved: `100`, cycle: true }))).toBe(`1`);
    expect(getNextUnreservedValue(sequence({ lastReserved: `1`, increment: `-1`, cycle: true }))).toBe(`100`);
  });

  test(`Does not lose digits of large values`, () => {
    expect(getNextUnreservedValue(sequence({ lastReserved: `9223372036854775800`, maximum: `9223372036854775807` }))).toBe(`9223372036854775801`);
  });

  test(`After the values of a column`, () => {
    expect(getValueAfter(sequence({ start: `10` }))).toBe(`10`);
    expect(getValueAfter(sequence(), `41`)).toBe(`42`);
    expect(getValueAfter(sequence({ increment: `-1` }), `41`)).toBe(`40`);
    // Values out of the range of the sequence
    expect(getValueAfter(sequence({ minimum: `50` }), `3`)).toBe(`50`);
    expect(getValueAfter(sequence({ cycle: true }), `100`)).toBeUndefined();
  });

  test(`Cache statement`, () => {
    expect(getCacheStatement(`LIB.SEQ`, 50)).toBe(`ALTER SEQUENCE LIB.SEQ CACHE 50`);
    expect(getCacheStatement(`LIB.SEQ`, 0)).toBe(`ALTER SEQUENCE LIB.SEQ NO CACHE`);
  });

  test(`Restart statement`, () => {
    expect(getRestartStatement(`LIB.SEQ`, `500`)).toBe(`ALTER SEQUENCE LIB.SEQ RESTART WITH 500`);
  });
});
